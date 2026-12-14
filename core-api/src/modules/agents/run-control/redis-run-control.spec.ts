import type { FakeRedisNode } from './fake-redis.testing';
import { FakeRedisServer } from './fake-redis.testing';
import { RedisRunControl } from './redis-run-control';
import {
  DRAIN_ABORT_GRACE_MS,
  DRAIN_TIMEOUT_MS,
  LEASE_RENEW_MS,
  LEASE_TTL_MS,
  RunDrainingError,
  isRunInterrupted,
} from './run-control';

describe('RedisRunControl', () => {
  let server: FakeRedisServer;
  let nodeA: RedisRunControl;
  let nodeB: RedisRunControl;
  let redisA: FakeRedisNode;
  let redisB: FakeRedisNode;

  // Two API instances against one Redis
  const boot = async (redis: FakeRedisNode): Promise<RedisRunControl> => {
    const control = new RedisRunControl(redis as never);
    await control.onModuleInit();
    return control;
  };

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    server = new FakeRedisServer();
    redisA = server.connect();
    redisB = server.connect();
    nodeA = await boot(redisA);
    nodeB = await boot(redisB);
  });

  afterEach(async () => {
    await nodeA.onModuleDestroy();
    await nodeB.onModuleDestroy();
    jest.useRealTimers();
  });

  /** Lets queued pub/sub deliveries run */
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('shows a run to every instance until it is cleared', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    await expect(nodeA.isActive('c1')).resolves.toBe(true);
    await expect(nodeB.isActive('c1')).resolves.toBe(true);

    await nodeA.clear('c1', run);
    await expect(nodeB.isActive('c1')).resolves.toBe(false);
  });

  it('aborts the older run when a newer one registers on the same instance', async () => {
    const older = new AbortController();
    const newer = new AbortController();
    await nodeA.register('c1', older);
    await nodeA.register('c1', newer);

    expect(older.signal.aborted).toBe(true);
    expect(newer.signal.aborted).toBe(false);
  });

  it('ignores a clear from a run that was already superseded', async () => {
    const older = new AbortController();
    const newer = new AbortController();
    await nodeA.register('c1', older);
    await nodeA.register('c1', newer);

    await nodeA.clear('c1', older);

    await expect(nodeA.isActive('c1')).resolves.toBe(true);
  });

  it('aborts a run held by another instance when a newer one registers', async () => {
    const onA = new AbortController();
    const onB = new AbortController();
    await nodeA.register('c1', onA);
    await nodeB.register('c1', onB);
    await flush();

    expect(onA.signal.aborted).toBe(true);
    expect(onB.signal.aborted).toBe(false);
    await expect(nodeA.isActive('c1')).resolves.toBe(true);
  });

  it('stops a run from another instance, once', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    await expect(nodeB.abort('c1')).resolves.toBe(true);
    await flush();
    expect(run.signal.aborted).toBe(true);
    // Still registered until the run saved its stopped state and cleared itself
    await expect(nodeB.isActive('c1')).resolves.toBe(true);
    await expect(nodeB.abort('c1')).resolves.toBe(false);
  });

  it('stops a run on this instance without going through Redis', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    await expect(nodeA.abort('c1')).resolves.toBe(true);
    expect(run.signal.aborted).toBe(true);
    await expect(nodeA.abort('c1')).resolves.toBe(false);
  });

  it('has nothing to stop for a conversation without a run', async () => {
    await expect(nodeB.abort('unknown')).resolves.toBe(false);
  });

  it('still stops the run at its next renewal when the pub/sub message is lost', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);
    redisA.dropMessages = true;

    await nodeB.abort('c1');
    await flush();
    expect(run.signal.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(run.signal.aborted).toBe(true);
  });

  it('does not let an old stop request kill the next run of the conversation', async () => {
    const first = new AbortController();
    await nodeA.register('c1', first);
    redisA.dropMessages = true;
    await nodeB.abort('c1');
    await nodeA.clear('c1', first);

    const second = new AbortController();
    await nodeA.register('c1', second);
    await jest.advanceTimersByTimeAsync(LEASE_RENEW_MS);

    expect(second.signal.aborted).toBe(false);
  });

  it('stops the live run, not a superseded one still winding down on this instance', async () => {
    const older = new AbortController();
    const newer = new AbortController();
    await nodeA.register('c1', older);
    await nodeB.register('c1', newer);
    await flush();
    // `older` is aborted but has not cleared itself yet (it is saving its state)

    await expect(nodeA.abort('c1')).resolves.toBe(true);
    await flush();

    expect(newer.signal.aborted).toBe(true);
  });

  it('does not let a stop aimed at a replaced run kill its successor', async () => {
    const first = new AbortController();
    await nodeA.register('c1', first);
    const oldToken = await redisA.cacheClient.get('agents:run:lease:c1');
    const second = new AbortController();
    await nodeB.register('c1', second);
    await flush();

    // A stop that was decided while the first run held the lease arrives late
    await redisA.cacheClient.set(`agents:run:stop:c1:${oldToken}`, '1');
    await redisA.publish(
      'agents:run:stop',
      JSON.stringify({ conversationId: 'c1', token: oldToken }),
    );
    await jest.advanceTimersByTimeAsync(LEASE_RENEW_MS);

    expect(second.signal.aborted).toBe(false);
  });

  it('can stop the next run right after a stop of the previous one', async () => {
    const first = new AbortController();
    await nodeA.register('c1', first);
    redisA.dropMessages = true;
    await expect(nodeB.abort('c1')).resolves.toBe(true);
    await nodeA.clear('c1', first);

    const second = new AbortController();
    await nodeA.register('c1', second);

    // The earlier stop request must not make this one read "already requested"
    await expect(nodeB.abort('c1')).resolves.toBe(true);
  });

  it('ignores messages of other channels, even ones that name its conversation', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);
    // Another listener of the same connection keeps channels open, like the
    // approval sync does in the app
    await redisA.subscribe('agents:approval:sync', () => undefined);

    // What "allow all" announces: a conversation id and no token
    await redisB.publish(
      'agents:approval:sync',
      JSON.stringify({ type: 'queued', conversationId: 'c1', from: 'b' }),
    );
    await flush();

    expect(run.signal.aborted).toBe(false);
  });

  it('survives malformed stop messages', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    for (const message of ['null', '"c1"', '[]', '{"conversationId":7}', '{']) {
      await redisB.publish('agents:run:stop', message);
    }
    await flush();

    expect(run.signal.aborted).toBe(false);
  });

  it('keeps the lease alive while the run renews it', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    await jest.advanceTimersByTimeAsync(LEASE_TTL_MS * 3);

    await expect(nodeB.isActive('c1')).resolves.toBe(true);
    expect(run.signal.aborted).toBe(false);
  });

  it('lets the lease expire after a crash', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);
    // The process dies: no renewal, no clear
    redisA.cacheClient.eval = () => Promise.reject(new Error('process gone'));
    redisA.cacheClient.exists = () => Promise.reject(new Error('process gone'));

    await jest.advanceTimersByTimeAsync(LEASE_TTL_MS + 1);

    await expect(nodeB.isActive('c1')).resolves.toBe(false);
  });

  it('aborts a run that cannot renew its lease for a full lease period', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    server.down = true;
    await jest.advanceTimersByTimeAsync(LEASE_RENEW_MS);
    expect(run.signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(LEASE_TTL_MS);

    expect(run.signal.aborted).toBe(true);
  });

  it('refuses to register a run while Redis is unreachable', async () => {
    server.down = true;
    const run = new AbortController();

    await expect(nodeA.register('c1', run)).rejects.toThrow();

    server.down = false;
    await expect(nodeA.isActive('c1')).resolves.toBe(false);
  });

  it('aborts a run whose lease another run took over', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);
    redisA.dropMessages = true;
    // The newer run on B took the lease and its stop message to A was lost
    await nodeB.register('c1', new AbortController());

    await jest.advanceTimersByTimeAsync(LEASE_RENEW_MS);

    expect(run.signal.aborted).toBe(true);
  });

  it('reads isActive from this instance when Redis is unreachable', async () => {
    const run = new AbortController();
    await nodeA.register('c1', run);

    server.down = true;

    await expect(nodeA.isActive('c1')).resolves.toBe(true);
    await expect(nodeA.isActive('other')).resolves.toBe(false);
  });

  it('releases its leases on shutdown so other instances stop reporting the run', async () => {
    await nodeA.register('c1', new AbortController());

    await nodeA.onModuleDestroy();

    await expect(nodeB.isActive('c1')).resolves.toBe(false);
  });

  describe('draining for a deploy', () => {
    it('is not draining until asked', () => {
      expect(nodeA.isDraining()).toBe(false);
    });

    it('has nothing to wait for without runs', async () => {
      await nodeA.drain();
      expect(nodeA.isDraining()).toBe(true);
    });

    it('refuses new runs while draining, without taking a lease', async () => {
      const draining = nodeA.drain();
      const run = new AbortController();

      await expect(nodeA.register('c1', run)).rejects.toThrow(RunDrainingError);
      await draining;
      await expect(nodeA.register('c1', run)).rejects.toThrow(RunDrainingError);
      await expect(nodeB.isActive('c1')).resolves.toBe(false);
    });

    it('lets a running run finish and returns as soon as it has cleared', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      let drained = false;
      const draining = nodeA.drain().then(() => {
        drained = true;
      });
      await jest.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS / 2);
      expect(drained).toBe(false);
      expect(run.signal.aborted).toBe(false);

      await nodeA.clear('c1', run);
      await draining;

      expect(drained).toBe(true);
      expect(run.signal.aborted).toBe(false);
    });

    it('keeps the lease of a run it waits for', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      const draining = nodeA.drain();
      await jest.advanceTimersByTimeAsync(LEASE_TTL_MS * 1.5);

      await expect(nodeB.isActive('c1')).resolves.toBe(true);
      await nodeA.clear('c1', run);
      await draining;
    });

    it('aborts the runs left after the bound as interrupted, and waits for them to save', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      let drained = false;
      const draining = nodeA.drain().then(() => {
        drained = true;
      });
      await jest.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS - 1);
      expect(run.signal.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      expect(run.signal.aborted).toBe(true);
      expect(isRunInterrupted(run.signal)).toBe(true);
      // Still saving its interrupted state
      expect(drained).toBe(false);

      await nodeA.clear('c1', run);
      await draining;
      expect(drained).toBe(true);
    });

    it('stops waiting for a run that ignores the abort once the grace period is over', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      const draining = nodeA.drain();
      await jest.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS + DRAIN_ABORT_GRACE_MS);

      await expect(draining).resolves.toBeUndefined();
    });

    it('takes the bound from its argument', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      const draining = nodeA.drain(1_000);
      await jest.advanceTimersByTimeAsync(1_000);

      expect(isRunInterrupted(run.signal)).toBe(true);
      await nodeA.clear('c1', run);
      await draining;
    });

    it('drains once: a second call joins the first', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      const first = nodeA.drain(1_000);
      const second = nodeA.drain(60_000);
      expect(second).toBe(first);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(isRunInterrupted(run.signal)).toBe(true);
      await nodeA.clear('c1', run);
      await first;
    });

    it('does not mark a run stopped by the user as interrupted', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      await nodeB.abort('c1');
      await flush();

      expect(run.signal.aborted).toBe(true);
      expect(isRunInterrupted(run.signal)).toBe(false);
    });

    it('waits for a drain in progress before releasing leases on shutdown', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);
      void nodeA.drain(1_000);

      const destroyed = nodeA.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(500);
      await expect(nodeB.isActive('c1')).resolves.toBe(true);

      await jest.advanceTimersByTimeAsync(500);
      await nodeA.clear('c1', run);
      await destroyed;
      await expect(nodeB.isActive('c1')).resolves.toBe(false);
    });

    it('aborts the runs left at shutdown as interrupted when no drain ran', async () => {
      const run = new AbortController();
      await nodeA.register('c1', run);

      await nodeA.onModuleDestroy();

      expect(isRunInterrupted(run.signal)).toBe(true);
      await expect(nodeB.isActive('c1')).resolves.toBe(false);
    });
  });
});
