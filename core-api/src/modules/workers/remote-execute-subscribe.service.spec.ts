/* eslint-disable @typescript-eslint/no-unsafe-return */
import { IsNull } from 'typeorm';
import { WorkerScope, WorkerType } from '@/common/enums/enum';
import {
  REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
  REMOTE_EXECUTE_ACCEPTED,
  REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL,
  REMOTE_EXECUTE_HOLDER_REFRESH_MS,
  REMOTE_EXECUTE_HOLDER_TTL_S,
  REMOTE_EXECUTE_PING_INTERVAL_MS,
  RemoteExecuteSubscribeService,
} from './remote-execute-subscribe.service';

const worker = (
  id: string,
  workspaceId: string | null,
  scope: WorkerScope,
  type: WorkerType = WorkerType.BUILT_IN,
) =>
  ({
    id,
    workspaceId,
    scope,
    type,
    workspace: workspaceId ? { id: workspaceId } : null,
  }) as any;

/** A global worker: cloud scope + built-in, as createCloudWorker makes it. */
const globalWorker = (id: string) => worker(id, null, WorkerScope.CLOUD);

describe('RemoteExecuteSubscribeService — agent worker scoping', () => {
  const workersService = {
    enableAgentMode: jest.fn().mockResolvedValue(undefined),
    setAgentMode: jest.fn().mockResolvedValue(undefined),
    isAgentWorkerForWorkspace: jest.fn().mockResolvedValue(false),
    supportsObscuraBrowser: jest.fn().mockResolvedValue(false),
  };
  const qb = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({}),
  };
  const conversationRepo = {
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(() => qb),
  };
  const redis = {
    get: jest.fn().mockResolvedValue(null),
    setex: jest.fn().mockResolvedValue('OK'),
    setWithExpiry: jest.fn().mockResolvedValue('OK'),
    deleteIfEquals: jest.fn().mockResolvedValue(true),
    setUnlessNewerStamp: jest.fn().mockResolvedValue(true),
    setIfAbsent: jest.fn().mockResolvedValue(true),
    setIfAbsentWhileEquals: jest.fn().mockResolvedValue('set'),
    del: jest.fn().mockResolvedValue(1),
    publish: jest.fn().mockResolvedValue(1),
    subscribe: jest.fn().mockResolvedValue(undefined),
    unsubscribe: jest.fn().mockResolvedValue(undefined),
  };
  /** The agent browser image this instance resolves for a forwarded call. */
  const connectorRegistry = {
    getAgentBrowser: jest.fn(() => ({ image: 'img:1' })),
  };
  let service: RemoteExecuteSubscribeService;

  const connect = (w: any, options: { sandboxed?: boolean } = {}) => {
    const reg = service.registerWorker(w, options);
    const seen: any[] = [];
    reg.observable.subscribe((e) => seen.push(e));
    return seen;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    redis.get.mockResolvedValue(null);
    redis.setUnlessNewerStamp.mockResolvedValue(true);
    redis.setIfAbsent.mockResolvedValue(true);
    redis.setIfAbsentWhileEquals.mockResolvedValue('set');
    connectorRegistry.getAgentBrowser.mockImplementation(() => ({ image: 'img:1' }));
    service = new RemoteExecuteSubscribeService(
      workersService as any,
      conversationRepo as any,
      redis as any,
      connectorRegistry as any,
    );
  });

  it('never resolves a worker of another workspace', async () => {
    connect(worker('w-other', 'ws-2', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

    await expect(
      service.pickConversationWorker('c1', 'ws-1'),
    ).resolves.toBeNull();
  });

  it('serves any workspace from a sandboxed global worker and enables agent mode for it', async () => {
    connect(globalWorker('w-cloud'), { sandboxed: true });
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
      { workerId: 'w-cloud', pin: true },
    );
    await expect(service.pickConversationWorker('c1', 'ws-2')).resolves.toEqual(
      { workerId: 'w-cloud', pin: true },
    );
    expect(workersService.enableAgentMode).toHaveBeenCalledWith('w-cloud');
  });

  it("prefers the workspace's own worker over a global one", async () => {
    connect(globalWorker('w-cloud'), { sandboxed: true });
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
      { workerId: 'w-own', pin: true },
    );
    // Another workspace only has the global one
    await expect(service.pickConversationWorker('c1', 'ws-2')).resolves.toEqual(
      { workerId: 'w-cloud', pin: true },
    );
  });

  it('falls back to a connected worker of the same workspace, pinned only after the push', async () => {
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
      { workerId: 'w-own', pin: true },
    );
    // Picking persists nothing: a failed push must not pin a dead worker.
    expect(qb.execute).not.toHaveBeenCalled();
    expect(redis.setex).not.toHaveBeenCalled();

    qb.execute.mockResolvedValueOnce({ affected: 1 });
    await service.claimConversationPin('c1', 'w-own');
    expect(qb.set).toHaveBeenCalledWith({ workerId: 'w-own' });
    expect(redis.setex).toHaveBeenCalledWith(
      'agent:conv:worker:c1',
      expect.any(Number),
      'w-own',
    );
  });

  it('pushCommandWithConversation pins a fresh conversation after the push, first writer wins', async () => {
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });
    qb.execute.mockResolvedValueOnce({ affected: 1 });

    await expect(
      service.pushCommandWithConversation('c1', 'ws-1', 's1', 'id'),
    ).resolves.toMatchObject({ workerId: 'w-own' });
    expect(qb.set).toHaveBeenCalledWith({ workerId: 'w-own' });
    expect(qb.where).toHaveBeenCalledWith([{ id: 'c1', workerId: IsNull() }]);
    expect(redis.setex).toHaveBeenCalledWith(
      'agent:conv:worker:c1',
      expect.any(Number),
      'w-own',
    );
  });

  it('pushCommandWithConversation keeps the command but not the pin when a browser call claimed first', async () => {
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });
    // Meanwhile a browser call pinned the conversation to another worker
    qb.execute.mockResolvedValueOnce({ affected: 0 });

    await expect(
      service.pushCommandWithConversation('c1', 'ws-1', 's1', 'id'),
    ).resolves.toMatchObject({ workerId: 'w-own', sessionId: 's1' });
    // The claim matched no row: the browser's pin stays, nothing cached
    expect(qb.where).toHaveBeenCalledWith([{ id: 'c1', workerId: IsNull() }]);
    expect(redis.setex).not.toHaveBeenCalled();
  });

  describe('fallback preference', () => {
    const onlyNew = (id: string) => Promise.resolve(id === 'w-new');

    it('picks a fallback worker the caller accepts over an earlier connected one', async () => {
      connect(worker('w-old', 'ws-1', WorkerScope.WORKSPACE));
      connect(worker('w-new', 'ws-1', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await expect(
        service.pickConversationWorker('c1', 'ws-1', onlyNew),
      ).resolves.toEqual({ workerId: 'w-new', pin: true });
    });

    it("still prefers the workspace's own accepted worker over an accepted global one", async () => {
      connect(globalWorker('w-cloud'), { sandboxed: true });
      connect(worker('w-new', 'ws-1', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await expect(
        service.pickConversationWorker('c1', 'ws-1', () => Promise.resolve(true)),
      ).resolves.toEqual({ workerId: 'w-new', pin: true });
    });

    it('falls back to the usual pick when no connected worker is accepted', async () => {
      connect(worker('w-old', 'ws-1', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await expect(
        service.pickConversationWorker('c1', 'ws-1', onlyNew),
      ).resolves.toEqual({ workerId: 'w-old', pin: true });
    });

    it('never replaces an online pin with an accepted worker', async () => {
      connect(worker('w-old', 'ws-1', WorkerScope.WORKSPACE));
      connect(worker('w-new', 'ws-1', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-old' });

      await expect(
        service.pickConversationWorker('c1', 'ws-1', onlyNew),
      ).resolves.toEqual({ workerId: 'w-old', pin: false });
    });
  });

  it('pushCommandWithConversation does not pin when the push fails', async () => {
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });
    jest.spyOn(service, 'pushCommand').mockReturnValue(null);

    await expect(
      service.pushCommandWithConversation('c1', 'ws-1', 's1', 'id'),
    ).resolves.toBeNull();
    expect(qb.execute).not.toHaveBeenCalled();
  });

  describe('interceptTls', () => {
    it('forwards interceptTls on the no-conversation branch', async () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));

      await service.pushCommandWithConversation('', 'ws-1', 's1', 'id', undefined, {
        interceptTls: true,
      });

      expect(seen[0]).toMatchObject({ sessionId: 's1', interceptTls: true });
    });

    it('forwards interceptTls on the pinned-conversation branch', async () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await service.pushCommandWithConversation('c1', 'ws-1', 's1', 'id', undefined, {
        interceptTls: true,
      });

      expect(seen[0]).toMatchObject({ sessionId: 's1', interceptTls: true });
    });

    it('defaults to false when the caller passes no option', async () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));

      await service.pushCommandWithConversation('', 'ws-1', 's1', 'id');

      expect(seen[0].interceptTls).toBe(false);
    });

    it.each([
      ['no-conversation', ''],
      ['conversation', 'c1'],
    ])(
      'sends interceptTls false when beforePush reports no log session (%s branch)',
      async (_branch, conversationId) => {
        const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
        conversationRepo.findOne.mockResolvedValue({
          id: 'c1',
          workerId: null,
        });

        await service.pushCommandWithConversation(
          conversationId,
          'ws-1',
          's1',
          'id',
          () => Promise.resolve(false),
          { interceptTls: true },
        );

        expect(seen[0].interceptTls).toBe(false);
      },
    );

    it('pushCommandWithSession sends interceptTls false', () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));

      service.pushCommandWithSession('s1', 'id', 'ws-1');

      expect(seen[0].interceptTls).toBe(false);
    });
  });

  it('sends no browser image on a COMMAND event', async () => {
    const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));

    await service.pushCommandWithConversation('', 'ws-1', 's1', 'id');

    expect(seen[0]).not.toHaveProperty('browserImage');
  });

  describe('browser calls', () => {
    const key = `b-${'a'.repeat(64)}`;

    it('pushes a BROWSER_CALL with the call id as session, the key, image, body, live view and workspace', () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      const body = Buffer.from('{"jsonrpc":"2.0","id":1}');

      expect(
        service.pushBrowserCall({
          workerId: 'w-own',
          id: 'call-1',
          sessionKey: key,
          image: 'img:1',
          body,
          liveView: true,
          workspaceId: 'ws-1',
        }),
      ).toBe(true);

      expect(seen[0]).toEqual({
        id: 'call-1',
        workerId: 'w-own',
        type: 6,
        sessionId: 'call-1',
        command: '',
        browserSession: key,
        browserRequest: body,
        browserLiveView: true,
        browserImage: 'img:1',
        browserWorkspaceId: 'ws-1',
        browserWorkspaceWorker: true,
      });
      // The worker's reply for the call is accepted from it only
      expect(service.isResultFromAssignedWorker('call-1', 'w-own')).toBe(true);
      expect(service.isResultFromAssignedWorker('call-1', 'w-other')).toBe(
        false,
      );
    });

    it('marks a call to a shared global worker as not the workspace\'s own', () => {
      const seen = connect(worker('w-global', null, WorkerScope.CLOUD), {
        sandboxed: true,
      });
      service.pushBrowserCall({
        workerId: 'w-global',
        id: 'call-2',
        sessionKey: key,
        image: 'img:1',
        body: Buffer.from('{}'),
        liveView: false,
        workspaceId: 'ws-1',
      });
      // The worker then applies its per-workspace browser cap
      expect(seen[0]).toMatchObject({ browserWorkspaceWorker: false });
    });

    it('returns false when the worker stream is not on this instance', () => {
      expect(
        service.pushBrowserCall({
          workerId: 'w-gone',
          id: 'call-1',
          sessionKey: key,
          image: 'img:1',
          body: Buffer.from('{}'),
          liveView: false,
          workspaceId: 'ws-1',
        }),
      ).toBe(false);
      expect(service.isResultFromAssignedWorker('call-1', 'w-any')).toBe(true);
    });

    describe('a pinned worker whose stream another core instance holds', () => {
      const holderKey = (w: string) => `remote-execute:holder:${w}`;
      const redisHolds = (values: Record<string, string>) =>
        redis.get.mockImplementation((k: string) =>
          Promise.resolve(values[k] ?? null),
        );
      const pickBrowser = () =>
        service.pickConversationWorker('c1', 'ws-1', undefined, {
          allowRemote: true,
        });

      beforeEach(() => {
        // A local worker exists: the old code would serve the call from it
        connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
        workersService.isAgentWorkerForWorkspace.mockResolvedValue(true);
      });
      afterEach(() => {
        workersService.isAgentWorkerForWorkspace.mockResolvedValue(false);
      });

      it('picks the Redis pin as remote and keeps its cache entry', async () => {
        redisHolds({
          'agent:conv:worker:c1': 'w-far',
          [holderKey('w-far')]: 'another-instance',
        });

        await expect(pickBrowser()).resolves.toEqual({
          workerId: 'w-far',
          pin: false,
          remote: true,
        });
        expect(redis.del).not.toHaveBeenCalledWith('agent:conv:worker:c1');
      });

      it('picks the Postgres pin as remote and caches it for the next call', async () => {
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redisHolds({ [holderKey('w-far')]: 'another-instance' });

        await expect(pickBrowser()).resolves.toEqual({
          workerId: 'w-far',
          pin: false,
          remote: true,
        });
        // As a local pin is: the next call skips the Postgres read
        expect(redis.setex).toHaveBeenCalledWith(
          'agent:conv:worker:c1',
          expect.any(Number),
          'w-far',
        );
      });

      it('leaves command and tool-run routing as it was (no allowRemote)', async () => {
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redisHolds({ [holderKey('w-far')]: 'another-instance' });

        await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
          { workerId: 'w-own', pin: false },
        );
      });

      it('falls back to a local worker when no instance holds the pin', async () => {
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redisHolds({});

        await expect(pickBrowser()).resolves.toEqual({
          workerId: 'w-own',
          pin: false,
        });
      });

      it('falls back when the holder cannot be read', async () => {
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redis.get.mockRejectedValue(new Error('redis down'));

        await expect(pickBrowser()).resolves.toEqual({
          workerId: 'w-own',
          pin: false,
        });
      });

      it('never forwards to a pin outside the workspace', async () => {
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redisHolds({ [holderKey('w-far')]: 'another-instance' });
        workersService.isAgentWorkerForWorkspace.mockResolvedValue(false);

        await expect(pickBrowser()).resolves.toEqual({
          workerId: 'w-own',
          pin: true,
          replaces: 'w-far',
        });
      });

      it("reads another stream's mark of this same instance as not held elsewhere", async () => {
        connect(worker('w-own2', 'ws-1', WorkerScope.WORKSPACE));
        await new Promise((r) => setImmediate(r));
        const mine = redis.setWithExpiry.mock.calls[0][2] as string;
        const [instance] = mine.split(':');
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redisHolds({ [holderKey('w-far')]: `${instance}:old-stream:1` });

        await expect(pickBrowser()).resolves.not.toHaveProperty('remote');
      });

      it("reads its own leftover holder mark as offline, not as another instance's", async () => {
        const reg = service.registerWorker(
          worker('w-far', 'ws-1', WorkerScope.WORKSPACE),
        );
        reg.observable.subscribe();
        await new Promise((r) => setImmediate(r));
        const ownToken = redis.setWithExpiry.mock.calls.find(
          ([k]) => k === holderKey('w-far'),
        )?.[2] as string;
        expect(ownToken).toEqual(expect.any(String));
        service.disconnectWorker('w-far');
        conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: 'w-far' });
        redisHolds({ [holderKey('w-far')]: ownToken });

        await expect(pickBrowser()).resolves.toEqual({
          workerId: 'w-own',
          pin: false,
        });
      });
    });

    describe('a local stream another instance has taken over', () => {
      const markOf = (w: string) =>
        redis.setWithExpiry.mock.calls
          .filter(([k]) => k === `remote-execute:holder:${w}`)
          .at(-1)?.[2] as string;
      const setup = async () => {
        const reg = service.registerWorker(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        let completed = false;
        const seen: any[] = [];
        reg.observable.subscribe({
          next: (e) => seen.push(e),
          complete: () => (completed = true),
        });
        await new Promise((r) => setImmediate(r));
        return { mine: markOf('w-own'), completed: () => completed, seen };
      };

      it('is ended at once for a stream registered later on another instance', async () => {
        const { completed } = await setup();
        redis.get.mockResolvedValueOnce('other-instance:s9:9999999999999');

        await expect(service.yieldIfHeldElsewhere('w-own')).resolves.toBe(true);
        expect(completed()).toBe(true);
        expect(service.isAgentReady('w-own', 'ws-1')).toBe(false);
      });

      it('is kept, and its mark rewritten at once, for an older or unstamped foreign mark', async () => {
        const { mine, completed } = await setup();
        const stamp = Number(mine.split(':')[2]);
        redis.get
          .mockResolvedValueOnce(`other-instance:s9:${stamp - 1}`)
          .mockResolvedValueOnce('3f0c9a3e-7b1d-4c2e-9a4f-1d2e3f4a5b6c');
        for (let i = 0; i < 2; i++) {
          await expect(service.yieldIfHeldElsewhere('w-own')).resolves.toBe(
            false,
          );
        }
        expect(completed()).toBe(false);
        // The refresh (same rule, in Lua) puts our mark back without waiting 10 s
        expect(redis.setUnlessNewerStamp).toHaveBeenCalledTimes(2);
        expect(redis.setUnlessNewerStamp).toHaveBeenCalledWith(
          'remote-execute:holder:w-own',
          REMOTE_EXECUTE_HOLDER_TTL_S,
          mine,
          stamp,
        );
      });

      it('breaks an equal registration time on the full mark value, like the Lua', async () => {
        const { mine, completed } = await setup();
        const [, , stamp] = mine.split(':');
        // Instance tokens are hex UUIDs: '!' sorts before them, '~' after
        redis.get.mockResolvedValueOnce(`!:s9:${stamp}`);
        await expect(service.yieldIfHeldElsewhere('w-own')).resolves.toBe(false);
        expect(completed()).toBe(false);

        redis.get.mockResolvedValueOnce(`~:s9:${stamp}`);
        await expect(service.yieldIfHeldElsewhere('w-own')).resolves.toBe(true);
        expect(completed()).toBe(true);
      });

      it('is kept when the mark is ours, missing, unreadable or of another stream here', async () => {
        const { mine, completed } = await setup();
        const [instance] = mine.split(':');
        redis.get
          .mockResolvedValueOnce(mine)
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('redis down'))
          .mockResolvedValueOnce(`${instance}:older-stream:1`);
        for (let i = 0; i < 4; i++) {
          await expect(service.yieldIfHeldElsewhere('w-own')).resolves.toBe(
            false,
          );
        }
        expect(completed()).toBe(false);
        expect(redis.get).toHaveBeenCalledWith('remote-execute:holder:w-own');
      });

      it('reads nothing for a worker with no stream here', async () => {
        await expect(service.yieldIfHeldElsewhere('w-none')).resolves.toBe(
          false,
        );
        expect(redis.get).not.toHaveBeenCalled();
      });

      it('gets no BROWSER_CLOSE: the close is fanned out to the holder', async () => {
        const { seen, completed } = await setup();
        redis.get.mockResolvedValueOnce('other-instance:s9:9999999999999');

        await service.pushBrowserClose('w-own', key, 'ws-1');

        expect(seen.filter((e) => e.type === 7)).toHaveLength(0);
        expect(completed()).toBe(true);
        expect(redis.publish).toHaveBeenCalledWith(
          REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL,
          JSON.stringify({ workerId: 'w-own', sessionKey: key, workspaceId: 'ws-1' }),
        );
      });
    });

    describe('stream holder mark', () => {
      it('is written while this instance holds the stream and removed (if still ours) on disconnect', async () => {
        const reg = service.registerWorker(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        reg.observable.subscribe();
        await new Promise((r) => setImmediate(r));
        expect(redis.setWithExpiry).toHaveBeenCalledWith(
          'remote-execute:holder:w-own',
          REMOTE_EXECUTE_HOLDER_TTL_S,
          expect.any(String),
        );
        const token = redis.setWithExpiry.mock.calls[0][2] as string;

        service.disconnectWorker('w-own');
        await new Promise((r) => setImmediate(r));
        expect(redis.deleteIfEquals).toHaveBeenCalledWith(
          'remote-execute:holder:w-own',
          token,
        );
      });

      it('names this instance, the stream and its registration time', async () => {
        jest.useFakeTimers({ now: 1_700_000_000_000 });
        try {
          connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
          connect(worker('w-two', 'ws-1', WorkerScope.WORKSPACE));
          await jest.advanceTimersByTimeAsync(0);
          const [first, second] = redis.setWithExpiry.mock.calls.map(
            ([, , v]) => v as string,
          );
          expect(first).toMatch(/^[0-9a-f-]{36}:[0-9a-f-]{36}:1700000000000$/);
          // Same instance, another stream
          expect(second.split(':')[0]).toBe(first.split(':')[0]);
          expect(second.split(':')[1]).not.toBe(first.split(':')[1]);
        } finally {
          jest.useRealTimers();
        }
      });

      it("releases each stream's own mark on shutdown", async () => {
        connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
        await new Promise((r) => setImmediate(r));
        const mark = redis.setWithExpiry.mock.calls[0][2] as string;
        service.onModuleDestroy();
        expect(redis.deleteIfEquals).toHaveBeenCalledWith(
          'remote-execute:holder:w-own',
          mark,
        );
      });

      it('is refreshed while the stream stays open', async () => {
        jest.useFakeTimers();
        try {
          await service.onModuleInit();
          connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
          await jest.advanceTimersByTimeAsync(0);
          const writes = () =>
            redis.setWithExpiry.mock.calls.filter(
              ([k]) => k === 'remote-execute:holder:w-own',
            ).length;
          expect(writes()).toBe(1);
          const token = redis.setWithExpiry.mock.calls[0][2] as string;
          await jest.advanceTimersByTimeAsync(REMOTE_EXECUTE_HOLDER_REFRESH_MS);
          // The refresh never overwrites a newer stream's mark: never a plain SET
          expect(writes()).toBe(1);
          expect(redis.setUnlessNewerStamp).toHaveBeenCalledWith(
            'remote-execute:holder:w-own',
            REMOTE_EXECUTE_HOLDER_TTL_S,
            token,
            Number(token.split(':')[2]),
          );
          expect(REMOTE_EXECUTE_HOLDER_REFRESH_MS * 2).toBeLessThan(
            REMOTE_EXECUTE_HOLDER_TTL_S * 1000,
          );
        } finally {
          service.onModuleDestroy();
          jest.useRealTimers();
        }
      });

      it("closes this instance's stream when another instance has taken the worker over", async () => {
        jest.useFakeTimers();
        try {
          await service.onModuleInit();
          const reg = service.registerWorker(
            worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
          );
          let completed = false;
          reg.observable.subscribe({ complete: () => (completed = true) });
          await jest.advanceTimersByTimeAsync(0);
          redis.setUnlessNewerStamp.mockResolvedValueOnce(false);

          await jest.advanceTimersByTimeAsync(REMOTE_EXECUTE_HOLDER_REFRESH_MS);

          // The worker's newer stream is elsewhere: this one is stale
          expect(completed).toBe(true);
          expect(service.isAgentReady('w-own', 'ws-1')).toBe(false);
          // Its cleanup leaves the new holder's mark (compare-and-delete)
          expect(redis.deleteIfEquals).toHaveBeenCalledWith(
            'remote-execute:holder:w-own',
            redis.setWithExpiry.mock.calls[0][2],
          );
          expect(redis.setWithExpiry).toHaveBeenCalledTimes(1);
        } finally {
          service.onModuleDestroy();
          jest.useRealTimers();
        }
      });

      it('keeps the stream when the refresh cannot reach Redis', async () => {
        jest.useFakeTimers();
        try {
          await service.onModuleInit();
          const reg = service.registerWorker(
            worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
          );
          let completed = false;
          reg.observable.subscribe({ complete: () => (completed = true) });
          await jest.advanceTimersByTimeAsync(0);
          redis.setUnlessNewerStamp.mockRejectedValueOnce(new Error('redis down'));

          await jest.advanceTimersByTimeAsync(REMOTE_EXECUTE_HOLDER_REFRESH_MS);

          expect(completed).toBe(false);
          expect(service.isAgentReady('w-own', 'ws-1')).toBe(true);
        } finally {
          service.onModuleDestroy();
          jest.useRealTimers();
        }
      });
    });

    describe('forwarded browser calls', () => {
      const call = {
        workerId: 'w-own',
        id: 'call-9',
        sessionKey: key,
        image: 'img:1',
        body: Buffer.from('{"jsonrpc":"2.0","id":9}'),
        liveView: true,
        workspaceId: 'ws-1',
      };

      it('are published for the holder instance and recorded for the result check', async () => {
        await expect(service.forwardBrowserCall(call)).resolves.toBe(true);

        expect(redis.publish).toHaveBeenCalledWith(
          REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
          expect.any(String),
        );
        // A result this instance receives must still come from that worker
        expect(service.isResultFromAssignedWorker('call-9', 'w-own')).toBe(true);
        expect(service.isResultFromAssignedWorker('call-9', 'w-x')).toBe(false);
      });

      it('resolves false when the publish fails', async () => {
        redis.publish.mockRejectedValueOnce(new Error('redis down'));
        await expect(service.forwardBrowserCall(call)).resolves.toBe(false);
      });

      it('are abandoned by the caller only when it wins the claim', async () => {
        await expect(service.abandonForwardedBrowserCall('call-9')).resolves.toBe(
          true,
        );
        expect(redis.setIfAbsent).toHaveBeenCalledWith(
          'remote-execute:browser-call:call-9',
          'abandoned',
          120,
        );
        // The holder accepted it first
        redis.setIfAbsent.mockResolvedValueOnce(false);
        await expect(service.abandonForwardedBrowserCall('call-9')).resolves.toBe(
          false,
        );
        // Unknown: never claim the call was not sent
        redis.setIfAbsent.mockRejectedValueOnce(new Error('redis down'));
        await expect(service.abandonForwardedBrowserCall('call-9')).resolves.toBe(
          false,
        );
      });

      it('only the holder instance pushes a forwarded call; others and other channels drop it', async () => {
        await service.forwardBrowserCall(call);
        const message = redis.publish.mock.calls[0][1] as string;
        const holder = new RemoteExecuteSubscribeService(
          workersService as any,
          conversationRepo as any,
          redis as any,
          connectorRegistry as any,
        );
        redis.subscribe.mockClear();
        await holder.onModuleInit();
        const onMessage = redis.subscribe.mock.calls.find(
          ([ch]) => ch === REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
        )?.[1] as (ch: string, msg: string) => void;
        expect(onMessage).toEqual(expect.any(Function));

        // Not holding the stream (yet), garbage, another channel: nothing
        onMessage(REMOTE_EXECUTE_BROWSER_CALL_CHANNEL, message);
        onMessage(REMOTE_EXECUTE_BROWSER_CALL_CHANNEL, 'not json');
        const reg = holder.registerWorker(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        const seen: any[] = [];
        reg.observable.subscribe((e) => seen.push(e));
        onMessage('other-channel', message);
        await new Promise((r) => setImmediate(r));
        expect(seen).toHaveLength(0);

        onMessage(REMOTE_EXECUTE_BROWSER_CALL_CHANNEL, message);
        await new Promise((r) => setImmediate(r));
        expect(seen).toEqual([
          {
            id: 'call-9',
            workerId: 'w-own',
            type: 6,
            sessionId: 'call-9',
            command: '',
            browserSession: key,
            browserRequest: call.body,
            browserLiveView: true,
            browserImage: 'img:1',
            browserWorkspaceId: 'ws-1',
            browserWorkspaceWorker: true,
          },
        ]);
        expect(holder.isResultFromAssignedWorker('call-9', 'w-x')).toBe(false);
        holder.onModuleDestroy();
      });

      /** A holder instance with `w` connected, and its forwarded-call handler. */
      const holderWith = async (w: any) => {
        const holder = new RemoteExecuteSubscribeService(
          workersService as any,
          conversationRepo as any,
          redis as any,
          connectorRegistry as any,
        );
        redis.subscribe.mockClear();
        await holder.onModuleInit();
        const onMessage = redis.subscribe.mock.calls.find(
          ([ch]) => ch === REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
        )?.[1] as (ch: string, msg: string) => void;
        const seen: any[] = [];
        holder.registerWorker(w).observable.subscribe((e) => seen.push(e));
        const deliver = async (fields: object) => {
          onMessage(
            REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
            JSON.stringify({
              workerId: 'w-own',
              id: 'call-9',
              sessionKey: key,
              body: call.body.toString('base64'),
              liveView: true,
              workspaceId: 'ws-1',
              // What an older or forged sender puts on the wire; ignored
              image: 'img:1',
              ...fields,
            }),
          );
          // The handler claims the call in Redis before it pushes
          await new Promise((r) => setImmediate(r));
        };
        return { holder, seen, deliver };
      };

      it('are dropped when the worker may not serve the call\'s workspace', async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-2', WorkerScope.WORKSPACE),
        );
        await deliver({});
        expect(seen).toHaveLength(0);
        holder.onModuleDestroy();
      });

      it("start the holder's own agent browser image, never the message's", async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        await deliver({ image: 'attacker/obscura:evil' });
        expect(seen).toHaveLength(1);
        expect(seen[0].browserImage).toBe('img:1');
        holder.onModuleDestroy();
      });

      it('are acknowledged to the caller once pushed, and only then', async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        const acks = () =>
          redis.publish.mock.calls.filter(
            ([ch]) => ch === 'remote-execute:results:call-9',
          );
        await deliver({ workspaceId: 'ws-2' });
        expect(acks()).toHaveLength(0);

        await deliver({});
        expect(seen).toHaveLength(1);
        await new Promise((r) => setImmediate(r));
        expect(acks()).toHaveLength(1);
        expect(JSON.parse(acks()[0][1] as string)).toEqual({
          id: 'call-9',
          sessionId: 'call-9',
          type: REMOTE_EXECUTE_ACCEPTED,
        });
        holder.onModuleDestroy();
      });

      it('are claimed as accepted before the push, and dropped when the caller gave up first', async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        await deliver({});
        // Claimed only while this stream's mark is the worker's holder mark
        const mark = redis.setWithExpiry.mock.calls
          .filter(([k]) => k === 'remote-execute:holder:w-own')
          .at(-1)?.[2];
        expect(mark).toEqual(expect.stringMatching(/:\d+$/));
        expect(redis.setIfAbsentWhileEquals).toHaveBeenCalledWith(
          'remote-execute:holder:w-own',
          mark,
          'remote-execute:browser-call:call-9',
          'accepted',
          120,
        );
        expect(seen).toHaveLength(1);

        // The caller's receipt wait already claimed it as abandoned
        redis.setIfAbsentWhileEquals.mockResolvedValueOnce('exists');
        redis.publish.mockClear();
        await deliver({ id: 'call-10' });
        expect(seen).toHaveLength(1);
        expect(redis.publish).not.toHaveBeenCalled();
        holder.onModuleDestroy();
      });

      it('are left alone by a stream that is no longer the holder mark', async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        // The worker reconnected to another instance: its mark is not ours
        redis.setIfAbsentWhileEquals.mockResolvedValueOnce('guard-mismatch');
        redis.publish.mockClear();
        redis.deleteIfEquals.mockClear();
        await deliver({});
        expect(seen).toHaveLength(0);
        expect(redis.publish).not.toHaveBeenCalled();
        // The real holder's claim (if any) is not touched either
        expect(redis.deleteIfEquals).not.toHaveBeenCalled();
        holder.onModuleDestroy();
      });

      it('are not pushed when the claim cannot be written', async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        redis.setIfAbsentWhileEquals.mockRejectedValueOnce(
          new Error('redis down'),
        );
        await deliver({});
        expect(seen).toHaveLength(0);
        expect(redis.publish).not.toHaveBeenCalled();
        holder.onModuleDestroy();
      });

      it('give the claim back when the stream went away during the claim', async () => {
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        redis.setIfAbsentWhileEquals.mockImplementationOnce(() => {
          holder.disconnectWorker('w-own');
          return Promise.resolve('set');
        });
        await deliver({});
        expect(seen).toHaveLength(0);
        // The caller's receipt wait can then report it as never sent
        expect(redis.deleteIfEquals).toHaveBeenCalledWith(
          'remote-execute:browser-call:call-9',
          'accepted',
        );
        holder.onModuleDestroy();
      });

      it('are dropped when this instance has no agent browser in its manifest', async () => {
        connectorRegistry.getAgentBrowser.mockReturnValue(null as never);
        const { holder, seen, deliver } = await holderWith(
          worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        );
        await deliver({});
        expect(seen).toHaveLength(0);
        holder.onModuleDestroy();
      });
    });

    it('pushes a BROWSER_CLOSE with the key only when this instance holds the stream', async () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));

      await service.pushBrowserClose('w-own', key, 'ws-1');

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        workerId: 'w-own',
        type: 7,
        command: '',
        browserSession: key,
        // The worker closes only a session of this workspace
        browserWorkspaceId: 'ws-1',
      });
      expect(seen[0].id).toEqual(expect.any(String));
      expect(redis.publish).not.toHaveBeenCalled();
    });

    it('fans the close out on Redis when another instance holds the stream', async () => {
      await service.pushBrowserClose('w-remote', key, 'ws-1');

      expect(redis.publish).toHaveBeenCalledWith(
        REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL,
        JSON.stringify({ workerId: 'w-remote', sessionKey: key, workspaceId: 'ws-1' }),
      );
    });

    it('the holder instance pushes a fanned-out close; others and other channels drop it', async () => {
      let onMessage: (ch: string, msg: string) => void = () => undefined;
      redis.subscribe.mockImplementationOnce(
        (_ch: string, cb: (ch: string, msg: string) => void) => {
          onMessage = cb;
          return Promise.resolve();
        },
      );
      await service.onModuleInit();
      expect(redis.subscribe).toHaveBeenCalledWith(
        REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL,
        expect.any(Function),
      );
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      const msg = (workerId: string) =>
        JSON.stringify({ workerId, sessionKey: key, workspaceId: 'ws-1' });

      onMessage('other-channel', msg('w-own'));
      onMessage(REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL, msg('w-elsewhere'));
      onMessage(REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL, 'not json');
      expect(seen).toHaveLength(0);

      onMessage(REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL, msg('w-own'));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        type: 7,
        browserSession: key,
        browserWorkspaceId: 'ws-1',
      });
      // Delivered, not republished
      expect(redis.publish).not.toHaveBeenCalled();
    });

    it('an instance that never pushed the call accepts its result (empty resultWorkerMap)', () => {
      // The call was pushed by another instance; the worker's RemoteExecuteResult
      // landed here, which republishes it to Redis for the waiting instance.
      expect(service.isResultFromAssignedWorker('call-elsewhere', 'w-any')).toBe(
        true,
      );
    });

    describe('findConversationPin', () => {
      it('returns the Redis pin, never a fallback worker', async () => {
        connect(worker('w-local', 'ws-1', WorkerScope.WORKSPACE));
        redis.get.mockResolvedValue('w-remote');
        workersService.isAgentWorkerForWorkspace.mockResolvedValueOnce(true);

        await expect(service.findConversationPin('c1', 'ws-1')).resolves.toBe(
          'w-remote',
        );
        expect(conversationRepo.findOne).not.toHaveBeenCalled();
      });

      it('falls back to the Postgres pin, and to null when unpinned', async () => {
        conversationRepo.findOne.mockResolvedValueOnce({
          id: 'c1',
          workerId: 'w-pg',
        });
        workersService.isAgentWorkerForWorkspace.mockResolvedValueOnce(true);
        await expect(service.findConversationPin('c1', 'ws-1')).resolves.toBe(
          'w-pg',
        );

        connect(worker('w-local', 'ws-1', WorkerScope.WORKSPACE));
        conversationRepo.findOne.mockResolvedValueOnce({
          id: 'c1',
          workerId: null,
        });
        await expect(
          service.findConversationPin('c1', 'ws-1'),
        ).resolves.toBeNull();
      });

      it('ignores a pin that is not an agent worker of the workspace', async () => {
        redis.get.mockResolvedValue('w-foreign');
        workersService.isAgentWorkerForWorkspace.mockResolvedValueOnce(false);

        await expect(
          service.findConversationPin('c1', 'ws-1'),
        ).resolves.toBeNull();
        expect(workersService.isAgentWorkerForWorkspace).toHaveBeenCalledWith(
          'w-foreign',
          'ws-1',
        );
      });
    });

    it('asks the workers service, uncached, whether the worker runs the browser', async () => {
      workersService.supportsObscuraBrowser.mockResolvedValueOnce(true);

      await expect(service.workerSupportsBrowser('w-own')).resolves.toBe(true);
      expect(workersService.supportsObscuraBrowser).toHaveBeenCalledWith(
        'w-own',
      );
    });
  });

  describe('beforePush', () => {
    it('runs with the picked worker before the command reaches it', async () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });
      const pushedWhenCalled: number[] = [];
      const beforePush = jest.fn(() => {
        pushedWhenCalled.push(seen.length);
        return Promise.resolve();
      });

      await service.pushCommandWithConversation(
        'c1',
        'ws-1',
        's1',
        'id',
        beforePush,
      );

      expect(beforePush).toHaveBeenCalledWith('w-own');
      expect(pushedWhenCalled).toEqual([0]);
      expect(seen).toHaveLength(1);
    });

    it('runs on the no-conversation path too', async () => {
      const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      const beforePush = jest.fn(() => {
        expect(seen).toHaveLength(0);
        return Promise.resolve();
      });

      await service.pushCommandWithConversation(
        '',
        'ws-1',
        's1',
        'id',
        beforePush,
      );

      expect(beforePush).toHaveBeenCalledWith('w-own');
      expect(seen).toHaveLength(1);
    });

    it('is not called when no worker can take the command', async () => {
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });
      const beforePush = jest.fn();

      await expect(
        service.pushCommandWithConversation('c1', 'ws-1', 's1', 'id', beforePush),
      ).resolves.toBeNull();
      await expect(
        service.pushCommandWithConversation('', 'ws-1', 's2', 'id', beforePush),
      ).resolves.toBeNull();
      expect(beforePush).not.toHaveBeenCalled();
    });
  });

  it('keeps an in-scope offline pin and serves this push from a fallback', async () => {
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({
      id: 'c1',
      workerId: 'w-chosen',
    });
    workersService.isAgentWorkerForWorkspace.mockResolvedValue(true);

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
      { workerId: 'w-own', pin: false },
    );
    expect(qb.execute).not.toHaveBeenCalled();
  });

  it('keeps a pinned global worker', async () => {
    connect(globalWorker('w-cloud'), { sandboxed: true });
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    redis.get.mockResolvedValue('w-cloud');

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
      { workerId: 'w-cloud', pin: false },
    );
    expect(redis.del).not.toHaveBeenCalled();
  });

  it("clears a pre-existing pin to another workspace's worker and uses its own", async () => {
    connect(worker('w-foreign', 'ws-2', WorkerScope.WORKSPACE));
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    redis.get.mockResolvedValue('w-foreign');
    conversationRepo.findOne.mockResolvedValue({
      id: 'c1',
      workerId: 'w-foreign',
    });
    workersService.isAgentWorkerForWorkspace.mockResolvedValue(false);

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual(
      { workerId: 'w-own', pin: true, replaces: 'w-foreign' },
    );
    expect(redis.del).toHaveBeenCalledWith('agent:conv:worker:c1');
  });

  it('keeps an in-scope pin whose worker is offline, with no fallback', async () => {
    conversationRepo.findOne.mockResolvedValue({
      id: 'c1',
      workerId: 'w-offline',
    });
    workersService.isAgentWorkerForWorkspace.mockResolvedValue(true);

    await expect(
      service.pickConversationWorker('c1', 'ws-1'),
    ).resolves.toBeNull();
    expect(workersService.isAgentWorkerForWorkspace).toHaveBeenCalledWith(
      'w-offline',
      'ws-1',
    );
    expect(qb.set).not.toHaveBeenCalled();
    expect(qb.execute).not.toHaveBeenCalled();
  });

  it('names the out-of-scope pin a fallback pick replaces', async () => {
    connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    conversationRepo.findOne.mockResolvedValue({
      id: 'c1',
      workerId: 'w-foreign',
    });
    workersService.isAgentWorkerForWorkspace.mockResolvedValue(false);

    await expect(service.pickConversationWorker('c1', 'ws-1')).resolves.toEqual({
      workerId: 'w-own',
      pin: true,
      replaces: 'w-foreign',
    });
  });

  describe('claimConversationPin', () => {
    it('writes the pin only over no pin, or the one the pick replaced, and caches a win', async () => {
      qb.execute.mockResolvedValueOnce({ affected: 1 });

      await expect(
        service.claimConversationPin('c1', 'w-own', 'w-foreign'),
      ).resolves.toBe(true);
      expect(qb.set).toHaveBeenCalledWith({ workerId: 'w-own' });
      // First writer wins: a concurrent claim no longer sees NULL / w-foreign
      expect(qb.where).toHaveBeenCalledWith([
        { id: 'c1', workerId: IsNull() },
        { id: 'c1', workerId: 'w-foreign' },
      ]);
      expect(redis.setex).toHaveBeenCalledWith(
        'agent:conv:worker:c1',
        expect.any(Number),
        'w-own',
      );
    });

    it('loses to a pin written first, and caches nothing', async () => {
      qb.execute.mockResolvedValueOnce({ affected: 0 });

      await expect(service.claimConversationPin('c1', 'w-own')).resolves.toBe(
        false,
      );
      expect(qb.where).toHaveBeenCalledWith([{ id: 'c1', workerId: IsNull() }]);
      expect(redis.setex).not.toHaveBeenCalled();
    });
  });

  it('clears an out-of-scope (foreign) pin to NULL when no fallback exists', async () => {
    conversationRepo.findOne.mockResolvedValue({
      id: 'c1',
      workerId: 'w-foreign',
    });
    workersService.isAgentWorkerForWorkspace.mockResolvedValue(false);

    await expect(
      service.pickConversationWorker('c1', 'ws-1'),
    ).resolves.toBeNull();
    expect(qb.set).toHaveBeenCalledWith({ workerId: null });
    // Only the pin it checked: one another call claimed meanwhile stays
    expect(qb.where).toHaveBeenCalledWith([{ id: 'c1', workerId: 'w-foreign' }]);
    expect(qb.execute).toHaveBeenCalled();
  });

  it('pushToolRun emits a RUN_TOOL event carrying the tool run', () => {
    const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    const toolRun = {
      tool: 'nmap',
      image: 'img',
      target: 'example.com',
      configJson: '',
    };

    expect(service.pushToolRun('w-own', 'call-1', toolRun)).toMatchObject({
      type: 3,
      sessionId: 'call-1',
      toolRun,
    });
    expect(seen.at(-1)).toMatchObject({ type: 3, toolRun });
    expect(service.pushToolRun('w-gone', 'call-1', toolRun)).toBeNull();
  });

  it('pushCancelToolRun emits a CANCEL_TOOL event for the session', () => {
    const seen = connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
    service.pushCancelToolRun('w-own', 'call-1');
    expect(seen.at(-1)).toMatchObject({ type: 4, sessionId: 'call-1' });
  });

  it('isAgentReady is true only while an in-scope worker is connected', () => {
    expect(service.isAgentReady('w-own', 'ws-1')).toBe(false);

    const reg = service.registerWorker(
      worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
    );
    const sub = reg.observable.subscribe();
    expect(service.isAgentReady('w-own', 'ws-1')).toBe(true);
    expect(service.isAgentReady('w-own', 'ws-2')).toBe(false);

    sub.unsubscribe();
    expect(service.isAgentReady('w-own', 'ws-1')).toBe(false);
  });

  it('disconnectWorker ends the stream of a removed worker and stops serving it', () => {
    const reg = service.registerWorker(
      worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
    );
    let completed = false;
    reg.observable.subscribe({ complete: () => (completed = true) });

    service.disconnectWorker('w-own');

    expect(completed).toBe(true);
    expect(service.isAgentReady('w-own', 'ws-1')).toBe(false);
  });

  it('disconnectWorker ignores a worker with no stream on this instance', () => {
    expect(() => service.disconnectWorker('w-unknown')).not.toThrow();
  });

  it('fails an in-flight tool run at once when its worker disconnects', () => {
    const reg = service.registerWorker(
      worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
    );
    const sub = reg.observable.subscribe();
    service.pushToolRun('w-own', 'call-1', {
      tool: 'nmap',
      image: 'img',
      target: 'example.com',
      configJson: '',
    });
    service.pushToolRun('w-own', 'call-done', {
      tool: 'nmap',
      image: 'img',
      target: 'example.com',
      configJson: '',
    });
    service.removeSession('call-done');

    sub.unsubscribe();

    expect(redis.publish).toHaveBeenCalledTimes(1);
    const [channel, raw] = redis.publish.mock.calls[0] as [string, string];
    expect(channel).toBe('remote-execute:results:call-1');
    expect(JSON.parse(raw)).toMatchObject({ sessionId: 'call-1', type: 4 });
  });

  describe('global workers', () => {
    it('never serves agents from a cloud PROVIDER worker, sandboxed or not', async () => {
      connect(
        worker('w-provider', null, WorkerScope.CLOUD, WorkerType.PROVIDER),
        { sandboxed: true },
      );
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await expect(
        service.pickConversationWorker('c1', 'ws-1'),
      ).resolves.toBeNull();
      expect(service.pushCommandWithSession('s1', 'id', 'ws-1')).toBeNull();
      expect(workersService.enableAgentMode).not.toHaveBeenCalled();
      expect(workersService.setAgentMode).toHaveBeenCalledWith(
        'w-provider',
        false,
      );
    });

    it('never serves agents from an unsandboxed global worker and disables its agent mode', async () => {
      connect(globalWorker('w-cloud'));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await expect(
        service.pickConversationWorker('c1', 'ws-1'),
      ).resolves.toBeNull();
      expect(service.pushCommandWithSession('s1', 'id', 'ws-1')).toBeNull();
      expect(workersService.enableAgentMode).not.toHaveBeenCalled();
      expect(workersService.setAgentMode).toHaveBeenCalledWith(
        'w-cloud',
        false,
      );
    });

    it('drops a cached pin to an unsandboxed global worker', async () => {
      connect(globalWorker('w-cloud'));
      connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      redis.get.mockResolvedValue('w-cloud');
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      await expect(
        service.pickConversationWorker('c1', 'ws-1'),
      ).resolves.toEqual({ workerId: 'w-own', pin: true });
      expect(redis.del).toHaveBeenCalledWith('agent:conv:worker:c1');
    });

    it('serves every workspace from a sandboxed global worker', () => {
      const seen = connect(globalWorker('w-cloud'), { sandboxed: true });

      expect(service.pushCommandWithSession('s1', 'id', 'ws-1')).toMatchObject({
        workerId: 'w-cloud',
        sessionId: 's1',
      });
      expect(service.pushCommandWithSession('s2', 'id', 'ws-2')).toMatchObject({
        workerId: 'w-cloud',
        sessionId: 's2',
      });
      expect(seen.filter((e) => e.type === 2)).toHaveLength(2);
      expect(workersService.enableAgentMode).toHaveBeenCalledWith('w-cloud');
      expect(workersService.setAgentMode).not.toHaveBeenCalled();
    });

    it('enables agent mode for a workspace worker without the sandbox header', () => {
      connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));

      expect(workersService.enableAgentMode).toHaveBeenCalledWith('w-own');
      expect(service.pushCommandWithSession('s1', 'id', 'ws-1')).toMatchObject({
        workerId: 'w-own',
      });
    });
  });

  describe('result origin', () => {
    const toolRun = {
      tool: 'nmap',
      image: 'img',
      target: 'example.com',
      configJson: '',
    };

    it('accepts results for a session only from the worker it was pushed to', () => {
      connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      connect(worker('w-other', 'ws-2', WorkerScope.WORKSPACE));

      service.pushCommand('w-own', 's1', 'id');
      expect(service.isResultFromAssignedWorker('s1', 'w-own')).toBe(true);
      expect(service.isResultFromAssignedWorker('s1', 'w-other')).toBe(false);
    });

    it('tracks the assignment on every push path', async () => {
      connect(worker('w-own', 'ws-1', WorkerScope.WORKSPACE));
      connect(worker('w-other', 'ws-2', WorkerScope.WORKSPACE));
      conversationRepo.findOne.mockResolvedValue({ id: 'c1', workerId: null });

      service.pushCommandWithSession('s-session', 'id', 'ws-1');
      await service.pushCommandWithConversation('c1', 'ws-1', 's-conv', 'id');
      await service.pushCommandWithConversation('', 'ws-1', 's-noconv', 'id');
      service.pushToolRun('w-own', 's-tool', toolRun);

      for (const sessionId of ['s-session', 's-conv', 's-noconv', 's-tool']) {
        expect(service.isResultFromAssignedWorker(sessionId, 'w-own')).toBe(
          true,
        );
        expect(service.isResultFromAssignedWorker(sessionId, 'w-other')).toBe(
          false,
        );
      }
    });

    it('accepts results for unknown sessions, removed sessions and after the worker disconnects', () => {
      const reg = service.registerWorker(
        worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
      );
      const sub = reg.observable.subscribe();
      expect(service.isResultFromAssignedWorker('s-unknown', 'w-x')).toBe(true);

      service.pushCommand('w-own', 's-done', 'id');
      service.removeSession('s-done');
      expect(service.isResultFromAssignedWorker('s-done', 'w-x')).toBe(true);

      service.pushToolRun('w-own', 's-run', toolRun);
      expect(service.isResultFromAssignedWorker('s-run', 'w-x')).toBe(false);
      sub.unsubscribe();
      expect(service.isResultFromAssignedWorker('s-run', 'w-x')).toBe(true);
    });

    it('follows the session to its new worker after a reassignment', () => {
      connect(worker('w-a', 'ws-1', WorkerScope.WORKSPACE));
      connect(worker('w-b', 'ws-1', WorkerScope.WORKSPACE));

      service.pushCommand('w-a', 's1', 'id');
      service.pushCommand('w-b', 's1', 'id');
      expect(service.isResultFromAssignedWorker('s1', 'w-a')).toBe(false);
      expect(service.isResultFromAssignedWorker('s1', 'w-b')).toBe(true);
    });
  });

  describe('keepalive', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const pings = (events: any[]) => events.filter((e) => e.type === 5);

    it('pings a worker that asked for keepalive until its stream ends', () => {
      const reg = service.registerWorker(
        worker('w-own', 'ws-1', WorkerScope.WORKSPACE),
        { keepalive: true },
      );
      const seen: any[] = [];
      const sub = reg.observable.subscribe((e) => seen.push(e));

      jest.advanceTimersByTime(REMOTE_EXECUTE_PING_INTERVAL_MS * 2);
      expect(pings(seen)).toHaveLength(2);

      sub.unsubscribe();
      jest.advanceTimersByTime(REMOTE_EXECUTE_PING_INTERVAL_MS * 2);
      expect(pings(seen)).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('never pings a worker that did not ask for it', () => {
      const seen = connect(worker('w-old', 'ws-1', WorkerScope.WORKSPACE));

      jest.advanceTimersByTime(REMOTE_EXECUTE_PING_INTERVAL_MS * 3);
      expect(pings(seen)).toHaveLength(0);
    });
  });
});
