import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Subject } from 'rxjs';
import type { FindOperator } from 'typeorm';
import { JobStatus, WorkerScope } from '@/common/enums/enum';
import { Job } from '@/modules/jobs-registry/entities/job.entity';
import { RedisService } from '@/services/redis/redis.service';
import {
  CANCEL_REPLAY_MAX,
  CANCEL_REPLAY_TTL_MS,
  WORKER_STREAM_CANCEL_CHANNEL,
  WORKER_STREAM_CANCEL_REPLAY_PREFIX,
  WORKER_STREAM_JOBS_CHANNEL,
  WorkerStreamRegistry,
} from './worker-stream-registry.service';

describe('WorkerStreamRegistry', () => {
  let registry: WorkerStreamRegistry;
  let publish: jest.Mock;
  let handlers: Map<string, (channel: string, message: string) => void>;
  let tx: Record<'zadd' | 'zremrangebyscore' | 'zremrangebyrank' | 'pexpire', jest.Mock> & {
    exec: jest.Mock;
  };
  let client: { multi: jest.Mock; zrangebyscore: jest.Mock };
  // Answers the replay filter: every asked job is still cancelled unless the
  // test says otherwise.
  let findJobs: jest.Mock;
  const order: string[] = [];

  const deliver = (message: unknown) => {
    handlers.get(WORKER_STREAM_CANCEL_CHANNEL)?.(
      WORKER_STREAM_CANCEL_CHANNEL,
      JSON.stringify(message),
    );
  };

  beforeEach(async () => {
    order.length = 0;
    publish = jest.fn(() => {
      order.push('publish');
      return Promise.resolve(1);
    });
    handlers = new Map();
    tx = {
      zadd: jest.fn().mockReturnThis(),
      zremrangebyscore: jest.fn().mockReturnThis(),
      zremrangebyrank: jest.fn().mockReturnThis(),
      pexpire: jest.fn().mockReturnThis(),
      exec: jest.fn(() => {
        order.push('remember');
        return Promise.resolve([]);
      }),
    };
    client = {
      multi: jest.fn(() => tx),
      zrangebyscore: jest.fn().mockResolvedValue([]),
    };
    findJobs = jest.fn(({ where }: { where: { id: FindOperator<string[]> } }) =>
      Promise.resolve((where.id.value).map((id) => ({ id }))),
    );
    const redis = {
      client,
      publish,
      subscribe: jest.fn(
        (channel: string, cb: (channel: string, message: string) => void) => {
          handlers.set(channel, cb);
          return Promise.resolve();
        },
      ),
      unsubscribe: jest.fn().mockResolvedValue(undefined),
    } as unknown as RedisService;

    const module = await Test.createTestingModule({
      providers: [
        WorkerStreamRegistry,
        { provide: RedisService, useValue: redis },
        { provide: getRepositoryToken(Job), useValue: { find: findJobs } },
      ],
    }).compile();

    registry = module.get(WorkerStreamRegistry);
    await registry.onModuleInit();
  });

  afterEach(() => {
    registry.onModuleDestroy();
  });

  it('delivers a cancel only to the newest stream for a worker', () => {
    // A reconnect replaces the stream. The stale teardown that follows must not
    // detach the new stream, and cancels must reach the live one.
    const stale = new Subject<Record<string, unknown>>();
    const staleReceived: Record<string, unknown>[] = [];
    stale.subscribe((value) => staleReceived.push(value));
    registry.register('worker-1', stale);

    const live = new Subject<Record<string, unknown>>();
    const liveReceived: Record<string, unknown>[] = [];
    live.subscribe((value) => liveReceived.push(value));
    registry.register('worker-1', live);

    // The replaced stream is closed by the registry, so anything subscribing to
    // it afterwards completes immediately.
    let staleCompleted = false;
    stale.subscribe({ complete: () => (staleCompleted = true) });
    expect(staleCompleted).toBe(true);
    staleReceived.length = 0;

    // A late teardown of the replaced stream must not unregister the live one.
    registry.unregister('worker-1', stale);

    deliver({ workerId: 'worker-1', jobId: 'job-1', reason: 'cancelled by user' });
    expect(liveReceived).toEqual([
      {
        cancel: {
          jobId: 'job-1',
          reason: 'cancelled by user',
          cancelledBy: undefined,
        },
      },
    ]);

    registry.unregister('worker-1', live);
    liveReceived.length = 0;
    deliver({ workerId: 'worker-1', jobId: 'job-2', reason: 'x' });
    expect(liveReceived).toHaveLength(0);
  });

  it('delivers a cancel to the instance holding the worker stream', () => {
    const subject = new Subject<Record<string, unknown>>();
    const received: Record<string, unknown>[] = [];
    subject.subscribe((value) => received.push(value));
    registry.register('worker-1', subject);

    deliver({
      workerId: 'worker-1',
      jobId: 'job-1',
      reason: 'cancelled by user',
    });

    expect(received).toEqual([
      {
        cancel: {
          jobId: 'job-1',
          reason: 'cancelled by user',
          cancelledBy: undefined,
        },
      },
    ]);
  });

  it('ignores cancels for workers another instance is streaming', () => {
    // No throw and no delivery: this instance holds no such stream.
    expect(() =>
      deliver({ workerId: 'worker-9', jobId: 'job-1', reason: 'x' }),
    ).not.toThrow();
  });

  it('ignores malformed and incomplete cancel payloads', () => {
    const subject = new Subject<Record<string, unknown>>();
    const received: Record<string, unknown>[] = [];
    subject.subscribe((value) => received.push(value));
    registry.register('worker-1', subject);

    handlers.get(WORKER_STREAM_CANCEL_CHANNEL)?.(
      WORKER_STREAM_CANCEL_CHANNEL,
      'not-json',
    );
    deliver({ workerId: 'worker-1' });

    expect(received).toHaveLength(0);
  });

  it('forwards the run generation of a cancel to the worker (#1015)', () => {
    const subject = new Subject<Record<string, unknown>>();
    const received: Record<string, unknown>[] = [];
    subject.subscribe((value) => received.push(value));
    registry.register('worker-1', subject);

    deliver({ workerId: 'worker-1', jobId: 'job-1', reason: 'x', runGeneration: 3 });

    expect(received).toEqual([
      { cancel: { jobId: 'job-1', reason: 'x', runGeneration: 3 } },
    ]);
  });

  it('publishes cancels to every instance', async () => {
    await registry.publishCancel({
      workerId: 'worker-1',
      jobId: 'job-1',
      reason: 'run cancelled by user',
    });

    expect(publish).toHaveBeenCalledWith(
      WORKER_STREAM_CANCEL_CHANNEL,
      expect.stringContaining('"jobId":"job-1"'),
    );
  });

  it('nudges only workers that can claim in the workspace', () => {
    const collect = () => {
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));
      return { subject, received };
    };
    const own = collect();
    const other = collect();
    const cloud = collect();
    registry.register('w-own', own.subject, { workspaceId: 'ws-1' });
    registry.register('w-other', other.subject, { workspaceId: 'ws-2' });
    registry.register('w-cloud', cloud.subject, { scope: WorkerScope.CLOUD });

    handlers.get(WORKER_STREAM_JOBS_CHANNEL)?.(WORKER_STREAM_JOBS_CHANNEL, 'ws-1');

    expect(own.received).toEqual([{ jobsAvailable: {} }]);
    expect(cloud.received).toEqual([{ jobsAvailable: {} }]);
    expect(other.received).toHaveLength(0);
  });

  it('keeps each handler to its own channel', () => {
    // RedisService hands every message to every callback.
    const subject = new Subject<Record<string, unknown>>();
    const received: Record<string, unknown>[] = [];
    subject.subscribe((value) => received.push(value));
    registry.register('worker-1', subject, { workspaceId: 'ws-1' });

    handlers.get(WORKER_STREAM_CANCEL_CHANNEL)?.(WORKER_STREAM_JOBS_CHANNEL, 'ws-1');
    handlers.get(WORKER_STREAM_JOBS_CHANNEL)?.(
      WORKER_STREAM_CANCEL_CHANNEL,
      JSON.stringify({ workerId: 'worker-1', jobId: 'job-1' }),
    );

    expect(received).toHaveLength(0);
  });

  it('publishes jobs-available hints to every instance', async () => {
    await registry.publishJobsAvailable('ws-1');
    expect(publish).toHaveBeenCalledWith(WORKER_STREAM_JOBS_CHANNEL, 'ws-1');
  });

  describe('cancels missed while the stream was down (#994)', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    it('remembers a cancel for its worker before publishing it', async () => {
      // A stream opening meanwhile is either registered in time for the live
      // event or finds the remembered one: never neither.
      await registry.publishCancel({
        workerId: 'worker-1',
        jobId: 'job-1',
        reason: 'cancelled by user',
        runGeneration: 2,
      });

      const key = `${WORKER_STREAM_CANCEL_REPLAY_PREFIX}worker-1`;
      // The run and the reason travel in the member: one key, trimmed as one.
      expect(tx.zadd).toHaveBeenCalledWith(
        key,
        expect.any(Number),
        JSON.stringify({ jobId: 'job-1', gen: 2, reason: 'cancelled by user' }),
      );
      expect(tx.zremrangebyscore).toHaveBeenCalledWith(
        key,
        '-inf',
        expect.any(Number),
      );
      expect(tx.zremrangebyrank).toHaveBeenCalledWith(
        key,
        0,
        -(CANCEL_REPLAY_MAX + 1),
      );
      expect(tx.pexpire).toHaveBeenCalledWith(key, CANCEL_REPLAY_TTL_MS);
      expect(order).toEqual(['remember', 'publish']);
    });

    it('still publishes when remembering fails', async () => {
      tx.exec.mockRejectedValueOnce(new Error('redis down'));

      await registry.publishCancel({ workerId: 'worker-1', jobId: 'job-1', reason: 'x' });

      expect(publish).toHaveBeenCalledWith(
        WORKER_STREAM_CANCEL_CHANNEL,
        expect.stringContaining('"jobId":"job-1"'),
      );
    });

    it('still publishes when a command of the transaction fails', async () => {
      tx.exec.mockResolvedValueOnce([[new Error('WRONGTYPE'), null]]);
      const warn = jest.spyOn(registry['logger'], 'warn').mockImplementation();

      await registry.publishCancel({ workerId: 'worker-1', jobId: 'job-1', reason: 'x' });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('WRONGTYPE'));
      expect(publish).toHaveBeenCalled();
    });

    const JOB_1 = '11111111-1111-4111-8111-111111111111';
    const JOB_2 = '22222222-2222-4222-8222-222222222222';
    const JOB_3 = '33333333-3333-4333-8333-333333333333';
    const entry = (jobId: string, gen?: number, reason = 'cancelled by user') =>
      JSON.stringify({ jobId, gen, reason });

    it('replays the recent cancels of a worker to its new stream', async () => {
      client.zrangebyscore.mockResolvedValueOnce([entry(JOB_1), entry(JOB_2)]);
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      const before = Date.now();
      registry.register('worker-1', subject);
      await flush();

      const [key, min, max] = client.zrangebyscore.mock.calls[0] as [string, number, string];
      expect(key).toBe(`${WORKER_STREAM_CANCEL_REPLAY_PREFIX}worker-1`);
      expect(min).toBeGreaterThanOrEqual(before - CANCEL_REPLAY_TTL_MS);
      expect(max).toBe('+inf');
      expect(received).toEqual([
        { cancel: { jobId: JOB_1, reason: 'cancelled by user' } },
        { cancel: { jobId: JOB_2, reason: 'cancelled by user' } },
      ]);
    });

    it('replays nothing into a stream replaced meanwhile', async () => {
      let resolve!: (ids: string[]) => void;
      client.zrangebyscore.mockReturnValueOnce(
        new Promise<string[]>((r) => (resolve = r)),
      );
      const stale = new Subject<Record<string, unknown>>();
      const staleReceived: Record<string, unknown>[] = [];
      stale.subscribe((value) => staleReceived.push(value));
      registry.register('worker-1', stale);
      registry.register('worker-1', new Subject<Record<string, unknown>>());

      resolve([entry(JOB_1)]);
      await flush();

      expect(staleReceived).toHaveLength(0);
    });

    describe('to a worker that honours run generations', () => {
      const frames = () => {
        const subject = new Subject<Record<string, unknown>>();
        const received: Record<string, unknown>[] = [];
        subject.subscribe((value) => received.push(value));
        return { subject, received };
      };

      it('replays the cancel of a run the job was re-run past', async () => {
        // Re-run while the stream was down: the old container still runs.
        client.zrangebyscore.mockResolvedValue([entry(JOB_1, 1)]);
        findJobs.mockResolvedValue([{ id: JOB_1, retryCount: 2 }]);
        // The first pass (status CANCELLED) no longer matches a re-run job.
        findJobs.mockResolvedValueOnce([]);
        const { subject, received } = frames();

        registry.register('worker-1', subject);
        registry.replaySupersededCancels('worker-1', subject);
        await flush();

        // Any status, any worker: the re-run may be anywhere by now.
        const [{ where }] = findJobs.mock.calls[1] as [
          { where: { id: FindOperator<string[]> } },
        ];
        expect(Object.keys(where)).toEqual(['id']);
        expect(received).toEqual([
          { cancel: { jobId: JOB_1, reason: 'cancelled by user', runGeneration: 1 } },
        ]);
      });

      it('adds nothing for the current run or a cancel that names no run', async () => {
        // The current run was replayed at register; a cancel without a run
        // stops by job id and would kill the re-run.
        client.zrangebyscore.mockResolvedValue([entry(JOB_1, 2), entry(JOB_2)]);
        findJobs.mockResolvedValue([
          { id: JOB_1, retryCount: 2 },
          { id: JOB_2, retryCount: 5 },
        ]);
        const { subject, received } = frames();

        registry.register('worker-1', subject);
        await flush();
        const atRegister = received.length;
        registry.replaySupersededCancels('worker-1', subject);
        await flush();

        expect(received).toHaveLength(atRegister);
      });

      it('ignores a stream that is no longer the live one', async () => {
        const { subject } = frames();
        registry.register('worker-1', subject);
        registry.register('worker-1', new Subject<Record<string, unknown>>());
        await flush();
        client.zrangebyscore.mockClear();

        registry.replaySupersededCancels('worker-1', subject);
        await flush();

        expect(client.zrangebyscore).not.toHaveBeenCalled();
      });

      it('leaves a stream that declared nothing on the current-run filter', async () => {
        client.zrangebyscore.mockResolvedValueOnce([entry(JOB_1, 1)]);
        findJobs.mockResolvedValueOnce([]);
        const { subject, received } = frames();

        registry.register('worker-1', subject);
        await flush();

        expect(received).toHaveLength(0);
        expect(findJobs).toHaveBeenCalledTimes(1);
      });
    });

    it('keeps the stream when the replay read fails', async () => {
      client.zrangebyscore.mockRejectedValueOnce(new Error('redis down'));
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      registry.register('worker-1', subject);
      await flush();
      deliver({ workerId: 'worker-1', jobId: JOB_3, reason: 'x' });

      expect(received).toEqual([
        { cancel: { jobId: JOB_3, reason: 'x', cancelledBy: undefined } },
      ]);
    });

    it('replays only the jobs still cancelled on that worker', async () => {
      // JOB_2 was re-run since its cancel (it keeps its id): stopping it on
      // this worker would kill the new run.
      client.zrangebyscore.mockResolvedValueOnce([entry(JOB_1), entry(JOB_2)]);
      findJobs.mockResolvedValueOnce([{ id: JOB_1 }]);
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      registry.register('worker-1', subject);
      await flush();

      const [{ where }] = findJobs.mock.calls[0] as [
        { where: { id: FindOperator<string[]>; status: JobStatus; workerId: string } },
      ];
      expect(where.id.value).toEqual([JOB_1, JOB_2]);
      expect(where.status).toBe(JobStatus.CANCELLED);
      expect(where.workerId).toBe('worker-1');
      expect(received).toEqual([
        { cancel: { jobId: JOB_1, reason: 'cancelled by user' } },
      ]);
    });

    it('replays the original reason and run of a cancel (#1015)', async () => {
      client.zrangebyscore.mockResolvedValueOnce([
        entry(JOB_1, 2, 'run cancelled by user'),
      ]);
      findJobs.mockResolvedValueOnce([{ id: JOB_1, retryCount: 2 }]);
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      registry.register('worker-1', subject);
      await flush();

      expect(received).toEqual([
        {
          cancel: {
            jobId: JOB_1,
            reason: 'run cancelled by user',
            runGeneration: 2,
          },
        },
      ]);
    });

    it('skips a cancel of a run the job has moved past (#1015)', async () => {
      // Cancelled at run 1, re-run (run 2), claimed by this worker and
      // cancelled again: only the run 2 cancel may reach it.
      client.zrangebyscore.mockResolvedValueOnce([entry(JOB_1, 1), entry(JOB_1, 2)]);
      findJobs.mockResolvedValueOnce([{ id: JOB_1, retryCount: 2 }]);
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      registry.register('worker-1', subject);
      await flush();

      const [{ where }] = findJobs.mock.calls[0] as [
        { where: { id: FindOperator<string[]> } },
      ];
      expect(where.id.value).toEqual([JOB_1]);
      expect(received).toEqual([
        { cancel: { jobId: JOB_1, reason: 'cancelled by user', runGeneration: 2 } },
      ]);
    });

    it('drops a member whose job id is not a UUID instead of failing the replay', async () => {
      // `jobs.id` is a uuid column: one bad id in `In(...)` fails the whole
      // read (22P02) and nothing would be replayed for 5 minutes.
      client.zrangebyscore.mockResolvedValueOnce([entry('not-a-uuid'), entry(JOB_1)]);
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      registry.register('worker-1', subject);
      await flush();

      const [{ where }] = findJobs.mock.calls[0] as [
        { where: { id: FindOperator<string[]> } },
      ];
      expect(where.id.value).toEqual([JOB_1]);
      expect(received).toEqual([
        { cancel: { jobId: JOB_1, reason: 'cancelled by user' } },
      ]);
    });

    it('drops a member that is not a JSON entry', async () => {
      client.zrangebyscore.mockResolvedValueOnce([JOB_1, '{oops']);

      registry.register('worker-1', new Subject<Record<string, unknown>>());
      await flush();

      expect(findJobs).not.toHaveBeenCalled();
    });

    it('reads no job when there is nothing to replay', async () => {
      registry.register('worker-1', new Subject<Record<string, unknown>>());
      await flush();

      expect(findJobs).not.toHaveBeenCalled();
    });

    it('replays nothing when the job read fails', async () => {
      client.zrangebyscore.mockResolvedValueOnce([entry(JOB_1)]);
      findJobs.mockRejectedValueOnce(new Error('db down'));
      const warn = jest.spyOn(registry['logger'], 'warn').mockImplementation();
      const subject = new Subject<Record<string, unknown>>();
      const received: Record<string, unknown>[] = [];
      subject.subscribe((value) => received.push(value));

      registry.register('worker-1', subject);
      await flush();

      expect(received).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
    });
  });
});
