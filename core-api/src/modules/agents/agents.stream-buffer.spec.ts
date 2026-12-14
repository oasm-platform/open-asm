/* eslint-disable @typescript-eslint/require-await */
import type { RedisService } from '@/services/redis/redis.service';
import { AgentsStreamBufferService } from './agents.stream-buffer';

/** Minimal in-memory stand-in for the one Redis stream + channel we use. */
class FakeRedis {
  entries: { id: string; fields: Record<string, string> }[] = [];
  private seq = 0;
  private subs = new Map<string, Set<(ch: string, msg: string) => void>>();

  del = jest.fn(async () => {
    this.entries = [];
    return 1;
  });

  xadd = jest.fn(async (_key: string, fields: Record<string, string>) => {
    const id = `${++this.seq}-0`;
    this.entries.push({ id, fields });
    return id;
  });

  publish = jest.fn(async (channel: string, message: string) => {
    const set = this.subs.get(channel);
    if (set) for (const cb of [...set]) cb(channel, message);
    return set?.size ?? 0;
  });

  expire = jest.fn(async () => true);

  xlast = jest.fn(async () => {
    const last = this.entries.at(-1);
    return last ? { id: last.id, fields: { ...last.fields } } : null;
  });

  xrange = jest.fn(
    async (_key: string, _start?: string, _end?: string, count?: number) =>
      this.entries
        .slice(0, count ?? this.entries.length)
        .map((e) => ({ id: e.id, fields: { ...e.fields } })),
  );

  subscribe = jest.fn(async (channel: string, cb: (c: string, m: string) => void) => {
    if (!this.subs.has(channel)) this.subs.set(channel, new Set());
    this.subs.get(channel)!.add(cb);
  });

  unsubscribe = jest.fn(
    async (channel: string, cb?: (c: string, m: string) => void) => {
      if (cb) this.subs.get(channel)?.delete(cb);
      else this.subs.delete(channel);
    },
  );

  hasSubscribers(channel: string): boolean {
    return (this.subs.get(channel)?.size ?? 0) > 0;
  }
}

function build() {
  const redis = new FakeRedis();
  const service = new AgentsStreamBufferService(
    redis as unknown as RedisService,
  );
  return { redis, service };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('AgentsStreamBufferService', () => {
  afterEach(() => jest.useRealTimers());

  it('appends a chunk and publishes it to live resumers', async () => {
    const { redis, service } = build();

    await service.append('c1', '{"type":"text","text":"hi"}');

    expect(redis.xadd).toHaveBeenCalledWith(
      'agent:stream:c1',
      { chunk: '{"type":"text","text":"hi"}' },
      expect.objectContaining({ maxLen: expect.any(Number) }),
    );
    expect(redis.publish).toHaveBeenCalledWith(
      'agent:stream:chan:c1',
      expect.stringContaining('"chunk"'),
    );
  });

  it('marks the stream done and shortens its TTL', async () => {
    const { redis, service } = build();

    await service.finish('c1');

    expect(redis.xadd).toHaveBeenCalledWith(
      'agent:stream:c1',
      { done: '1' },
      expect.any(Object),
    );
    expect(redis.expire).toHaveBeenCalledWith('agent:stream:c1', 120);
  });

  it('resets by deleting the buffer key and opening it with a begin marker', async () => {
    const { redis, service } = build();
    await service.append('c1', '{"n":0}');
    await service.reset('c1');
    expect(redis.del).toHaveBeenCalledWith('agent:stream:c1');
    expect(redis.entries.map((e) => e.fields)).toEqual([{ begin: '1' }]);
  });

  it('reads a buffer as streaming until its done marker', async () => {
    const { service } = build();
    expect(await service.isStreaming('c1')).toBe(false);

    await service.reset('c1');
    await service.append('c1', '{"n":0}');
    expect(await service.isStreaming('c1')).toBe(true);

    await service.finish('c1');
    expect(await service.isStreaming('c1')).toBe(false);
  });

  it('delivers the backlog before a chunk published while it was being read', async () => {
    const { redis, service } = build();
    await service.reset('c1');
    await service.append('c1', 'early');
    // A chunk lands while the backlog read is in flight
    const read = redis.xrange.getMockImplementation()!;
    let injected = false;
    redis.xrange.mockImplementation(async (...args: Parameters<typeof read>) => {
      const snapshot = await read(...args);
      // The full backlog read (the begin check asks for one entry)
      if (args[3] === undefined && !injected) {
        injected = true;
        await service.append('c1', 'late');
      }
      return snapshot;
    });

    const stream = await service.createResumeStream('c1', () => true);
    const reader = stream!.getReader();
    const first = await reader.read();
    const second = await reader.read();

    expect([first.value?.data, second.value?.data]).toEqual(['early', 'late']);
    await reader.cancel();
  });

  it('reads a Redis failure as not streaming', async () => {
    const { redis, service } = build();
    redis.xlast.mockRejectedValueOnce(new Error('down'));
    expect(await service.isStreaming('c1')).toBe(false);
  });

  it('has nothing to resume with no buffer and no active run', async () => {
    const { service } = build();
    const stream = await service.createResumeStream('c1', () => false);
    expect(stream).toBeNull();
  });

  it('has nothing to resume once the run finished', async () => {
    // The database holds the whole answer; replaying it would make the client
    // append it again onto its own copy.
    const { service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}');
    await service.append('c1', '{"n":2}');
    await service.finish('c1');

    expect(await service.createResumeStream('c1', () => false)).toBeNull();
  });

  it('replays the buffered chunks of a run still producing them', async () => {
    const { service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}');
    await service.append('c1', '{"n":2}');

    const stream = await service.createResumeStream('c1', () => true);
    const reader = stream!.getReader();
    expect((await reader.read()).value?.data).toBe('{"n":1}');
    expect((await reader.read()).value?.data).toBe('{"n":2}');

    await service.finish('c1');
    await tick();
    expect((await reader.read()).done).toBe(true);
  });

  it('replays the backlog, tails a live chunk, de-duplicates, then closes', async () => {
    const { redis, service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}'); // backlog

    const stream = await service.createResumeStream('c1', () => true);
    const reader = stream!.getReader();

    // Backlog replayed first
    expect((await reader.read()).value?.data).toBe('{"n":1}');

    // A live chunk arrives over pub/sub and is delivered
    await service.append('c1', '{"n":2}');
    await tick();
    expect((await reader.read()).value?.data).toBe('{"n":2}');

    // The run ends: the done marker closes the stream and unsubscribes
    await service.finish('c1');
    await tick();
    expect((await reader.read()).done).toBe(true);
    expect(redis.hasSubscribers('agent:stream:chan:c1')).toBe(false);
  });

  it('passes a live-only chunk to resumers without recording it', async () => {
    const { redis, service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}');

    const stream = await service.createResumeStream('c1', () => true);
    const reader = stream!.getReader();
    expect((await reader.read()).value?.data).toBe('{"n":1}');

    await service.publishLive('c1', '{"type":"data-browser-screenshot"}');
    await service.append('c1', '{"n":2}');
    await tick();
    expect((await reader.read()).value?.data).toBe(
      '{"type":"data-browser-screenshot"}',
    );
    expect((await reader.read()).value?.data).toBe('{"n":2}');

    // Never replayed to a later resumer
    expect(redis.entries.map((e) => e.fields.chunk)).toEqual([
      undefined, // the begin marker
      '{"n":1}',
      '{"n":2}',
    ]);
    await reader.cancel();
  });

  it('keeps tailing for one resumer when another of the run leaves', async () => {
    // The client that left (a closed tab, or the one that switched away and
    // came back) must not cut the live chunks of the one still reading
    const { redis, service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}');

    const left = await service.createResumeStream('c1', () => true);
    const stays = await service.createResumeStream('c1', () => true);
    const leftReader = left!.getReader();
    const reader = stays!.getReader();
    expect((await leftReader.read()).value?.data).toBe('{"n":1}');
    expect((await reader.read()).value?.data).toBe('{"n":1}');

    await leftReader.cancel();
    await service.append('c1', '{"n":2}');
    await tick();
    expect((await reader.read()).value?.data).toBe('{"n":2}');

    await service.finish('c1');
    await tick();
    expect((await reader.read()).done).toBe(true);
    expect(redis.hasSubscribers('agent:stream:chan:c1')).toBe(false);
  });

  it('does not replay a backlog trimmed past the start of the run', async () => {
    // A delta whose part started in a trimmed chunk breaks the client
    const { redis, service } = build();
    await service.reset('c1');
    await service.append('c1', '{"type":"reasoning-start","id":"r"}');
    await service.append('c1', '{"type":"reasoning-delta","id":"r"}');
    redis.entries.splice(0, 2);

    expect(await service.createResumeStream('c1', () => true)).toBeNull();
  });

  it('ends a resume whose backlog was trimmed after it was checked', async () => {
    const { redis, service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}');
    await service.append('c1', '{"n":2}');
    // The check still sees the begin marker; the backlog read does not
    redis.xrange.mockImplementationOnce(async () => [
      { id: '1-0', fields: { begin: '1' } },
    ]);
    redis.entries.splice(0, 2);
    const stream = await service.createResumeStream('c1', () => true);

    const reader = stream!.getReader();
    expect((await reader.read()).done).toBe(true);
    expect(redis.hasSubscribers('agent:stream:chan:c1')).toBe(false);
  });

  it('drops a resume whose run vanished without a done marker', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask'] });
    const { service } = build();
    await service.reset('c1');
    await service.append('c1', '{"n":1}');

    let active = true;
    const stream = await service.createResumeStream('c1', () => active);
    const reader = stream!.getReader();
    // Force `start` past the backlog, so the idle interval is registered.
    expect((await reader.read()).value?.data).toBe('{"n":1}');

    // Run disappears; the idle check closes the stream on its next pass.
    active = false;
    jest.advanceTimersByTime(10_000);
    await tick();
    expect((await reader.read()).done).toBe(true);
  });

  describe('stream cursor', () => {
    const drainAll = async (stream: ReadableStream<{ id?: string; data: string }>) => {
      const reader = stream.getReader();
      const out: { id?: string; data: string }[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return out;
        out.push(value);
      }
    };

    it('returns the stream id of an appended chunk', async () => {
      const { service } = build();
      await service.reset('c1');
      await expect(service.append('c1', '{"n":1}')).resolves.toBe('2-0');
    });

    it('returns null when the chunk could not be buffered', async () => {
      const { redis, service } = build();
      redis.xadd.mockRejectedValueOnce(new Error('down'));
      await expect(service.append('c1', '{"n":1}')).resolves.toBeNull();
    });

    it('replays each chunk with its stream id and none for a live-only one', async () => {
      const { service } = build();
      await service.reset('c1');
      await service.append('c1', '{"n":1}');

      const stream = await service.createResumeStream('c1', () => true);
      const reader = stream!.getReader();
      expect((await reader.read()).value).toEqual({ id: '2-0', data: '{"n":1}' });

      await service.publishLive('c1', '{"live":1}');
      await service.append('c1', '{"n":2}');
      await tick();
      expect((await reader.read()).value).toEqual({ data: '{"live":1}' });
      expect((await reader.read()).value).toEqual({ id: '3-0', data: '{"n":2}' });
      await reader.cancel();
    });

    it('resumes after the cursor instead of replaying from the start', async () => {
      const { service } = build();
      await service.reset('c1');
      await service.append('c1', '{"n":1}'); // 2-0
      await service.append('c1', '{"n":2}'); // 3-0
      await service.append('c1', '{"n":3}'); // 4-0

      const stream = await service.createResumeStream('c1', () => true, '3-0');
      const reader = stream!.getReader();
      expect((await reader.read()).value).toEqual({ id: '4-0', data: '{"n":3}' });

      await service.append('c1', '{"n":4}');
      await tick();
      expect((await reader.read()).value).toEqual({ id: '5-0', data: '{"n":4}' });
      await service.finish('c1');
      await tick();
      expect((await reader.read()).done).toBe(true);
    });

    it('compares the cursor numerically, not as text', async () => {
      const { redis, service } = build();
      redis.entries.push(
        { id: '9-0', fields: { begin: '1' } },
        { id: '9-1', fields: { chunk: '{"n":1}' } },
        { id: '10-0', fields: { chunk: '{"n":2}' } },
      );

      const stream = await service.createResumeStream('c1', () => true, '9-1');
      const reader = stream!.getReader();
      expect((await reader.read()).value).toEqual({ id: '10-0', data: '{"n":2}' });
      await reader.cancel();
    });

    it('still delivers the tail after the cursor of a run that finished meanwhile', async () => {
      // The client already has everything up to the cursor, so the rest is
      // safe to send and completes its copy of the answer
      const { service } = build();
      await service.reset('c1');
      await service.append('c1', '{"n":1}'); // 2-0
      await service.append('c1', '{"n":2}'); // 3-0
      await service.finish('c1');

      const stream = await service.createResumeStream('c1', () => false, '2-0');

      expect(await drainAll(stream!)).toEqual([{ id: '3-0', data: '{"n":2}' }]);
    });

    it('has nothing to send for a cursor already at the end of a finished run', async () => {
      const { service } = build();
      await service.reset('c1');
      await service.append('c1', '{"n":1}'); // 2-0
      await service.finish('c1');

      const stream = await service.createResumeStream('c1', () => false, '2-0');

      expect(await drainAll(stream!)).toEqual([]);
    });

    it('resumes from a cursor inside a backlog trimmed past the begin marker', async () => {
      const { redis, service } = build();
      await service.reset('c1');
      for (let n = 1; n <= 4; n++) await service.append('c1', `{"n":${n}}`);
      redis.entries.splice(0, 2); // begin marker and the first chunk trimmed

      const stream = await service.createResumeStream('c1', () => true, '3-0');
      const reader = stream!.getReader();
      expect((await reader.read()).value).toEqual({ id: '4-0', data: '{"n":3}' });
      await reader.cancel();
    });

    it('has nothing to resume when the cursor fell into the trimmed part', async () => {
      // Chunks between the cursor and the first one kept are gone
      const { redis, service } = build();
      await service.reset('c1');
      for (let n = 1; n <= 4; n++) await service.append('c1', `{"n":${n}}`);
      redis.entries.splice(0, 3);

      expect(await service.createResumeStream('c1', () => true, '2-0')).toBeNull();
    });
  });
});
