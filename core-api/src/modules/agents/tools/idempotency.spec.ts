import { FakeRedisServer } from '../run-control/fake-redis.testing';
import {
  TOOL_IDEMPOTENCY_TTL_S,
  runOncePerToolCall,
  toolIdempotencyKey,
} from './idempotency';

describe('runOncePerToolCall', () => {
  let server: FakeRedisServer;
  let redis: { cacheClient: ReturnType<FakeRedisServer['connect']>['cacheClient'] };

  beforeEach(() => {
    jest.useFakeTimers();
    server = new FakeRedisServer();
    redis = server.connect();
  });
  afterEach(() => jest.useRealTimers());

  const once = <T>(
    run: () => Promise<T>,
    options: { failOpen?: boolean; store?: (result: T) => boolean } = {},
    ids: { conversationId?: string; toolCallId?: string } = {
      conversationId: 'c1',
      toolCallId: 't1',
    },
  ) =>
    runOncePerToolCall(redis as never, { ...ids, ...options }, run);

  it('keys the record by conversation and tool call id', () => {
    expect(toolIdempotencyKey('c1', 't1')).toBe('agents:idem:c1:t1');
  });

  it('runs a reused tool call id again when its input differs', async () => {
    const first = jest.fn().mockResolvedValue('a');
    const second = jest.fn().mockResolvedValue('b');
    const ids = { conversationId: 'c1', toolCallId: 'call_0' };

    await runOncePerToolCall(redis as never, { ...ids, fingerprint: 'nmap a' }, first);
    const other = await runOncePerToolCall(redis as never, { ...ids, fingerprint: 'nmap b' }, second);
    const again = await runOncePerToolCall(redis as never, { ...ids, fingerprint: 'nmap a' }, first);

    expect(other).toEqual({ kind: 'ran', result: 'b' });
    expect(again).toEqual({ kind: 'replayed', result: 'a' });
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('keeps the claim when the call throws after its effect happened, so a retry does not repeat it', async () => {
    const run = jest.fn().mockRejectedValue(new Error('stdout could not be stored'));
    const ids = { conversationId: 'c1', toolCallId: 'call_0' };

    await expect(
      runOncePerToolCall(redis as never, { ...ids, keepOnError: () => true }, run),
    ).rejects.toThrow('stdout');
    const retry = await runOncePerToolCall(redis as never, ids, jest.fn().mockResolvedValue('again'));

    expect(retry).toMatchObject({ kind: 'refused', reason: 'in_flight' });
  });

  it('frees the claim when the call throws before any effect', async () => {
    const ids = { conversationId: 'c1', toolCallId: 'call_0' };
    await expect(
      runOncePerToolCall(redis as never, { ...ids, keepOnError: () => false }, () => Promise.reject(new Error('x'))),
    ).rejects.toThrow('x');

    const retry = await runOncePerToolCall(redis as never, ids, jest.fn().mockResolvedValue('ok'));

    expect(retry).toEqual({ kind: 'ran', result: 'ok' });
  });

  it('keeps parallel subagents of one conversation apart even with the same call id and input', async () => {
    const a = jest.fn().mockResolvedValue('a');
    const b = jest.fn().mockResolvedValue('b');
    const base = { conversationId: 'c1', toolCallId: 'call_0', fingerprint: 'nmap x' };

    await runOncePerToolCall(redis as never, { ...base, scope: 'sub-1' }, a);
    const other = await runOncePerToolCall(redis as never, { ...base, scope: 'sub-2' }, b);

    expect(other).toEqual({ kind: 'ran', result: 'b' });
  });

  it('runs the call and stores its result for an hour', async () => {
    const run = jest.fn().mockResolvedValue({ ok: 1 });

    const outcome = await once(run);

    expect(outcome).toEqual({ kind: 'ran', result: { ok: 1 } });
    const stored = server.read('agents:idem:c1:t1');
    expect(JSON.parse(stored!)).toEqual({ state: 'done', result: { ok: 1 } });
    jest.advanceTimersByTime(TOOL_IDEMPOTENCY_TTL_S * 1000 - 1);
    expect(server.read('agents:idem:c1:t1')).not.toBeNull();
    jest.advanceTimersByTime(1);
    expect(server.read('agents:idem:c1:t1')).toBeNull();
  });

  it('returns the stored result of a retried call without running it again', async () => {
    const run = jest.fn().mockResolvedValue({ ok: 1 });
    await once(run);

    const second = jest.fn().mockResolvedValue({ ok: 2 });
    const outcome = await once(second);

    expect(outcome).toEqual({ kind: 'replayed', result: { ok: 1 } });
    expect(second).not.toHaveBeenCalled();
  });

  it('does not share a record between conversations or call ids', async () => {
    await once(() => Promise.resolve('a'));

    const otherCall = await once(() => Promise.resolve('b'), {}, {
      conversationId: 'c1',
      toolCallId: 't2',
    });
    const otherChat = await once(() => Promise.resolve('c'), {}, {
      conversationId: 'c2',
      toolCallId: 't1',
    });

    expect(otherCall).toEqual({ kind: 'ran', result: 'b' });
    expect(otherChat).toEqual({ kind: 'ran', result: 'c' });
  });

  it('refuses a retry while the first call is still running', async () => {
    let finish: (value: string) => void = () => undefined;
    const first = once(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    await Promise.resolve();

    const second = jest.fn().mockResolvedValue('again');
    const outcome = await once(second);

    expect(outcome).toMatchObject({ kind: 'refused', reason: 'in_flight' });
    expect(second).not.toHaveBeenCalled();
    finish('done');
    await first;
  });

  it('refuses a retry of a call that never stored a result (interrupted)', async () => {
    server.write('agents:idem:c1:t1', JSON.stringify({ state: 'running' }), 1000);

    const run = jest.fn();
    const outcome = await once(run);

    expect(outcome).toMatchObject({ kind: 'refused', reason: 'in_flight' });
    expect(run).not.toHaveBeenCalled();
  });

  it('frees the record when the call throws, so a retry can run', async () => {
    await expect(once(() => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    expect(server.read('agents:idem:c1:t1')).toBeNull();

    await expect(once(() => Promise.resolve('ok'))).resolves.toEqual({
      kind: 'ran',
      result: 'ok',
    });
  });

  it('frees the record when the result is not worth keeping', async () => {
    const first = await once(() => Promise.resolve({ error: 'refused' }), {
      store: (result) => !('error' in result),
    });
    expect(first).toEqual({ kind: 'ran', result: { error: 'refused' } });
    expect(server.read('agents:idem:c1:t1')).toBeNull();

    const retry = jest.fn().mockResolvedValue({ ok: 1 });
    await once(retry);
    expect(retry).toHaveBeenCalled();
  });

  it('refuses without running when Redis is down and the call is fail-closed', async () => {
    server.down = true;
    const run = jest.fn();

    const outcome = await once(run);

    expect(outcome).toMatchObject({ kind: 'refused', reason: 'unavailable' });
    expect(run).not.toHaveBeenCalled();
  });

  it('runs anyway when Redis is down and the call is fail-open', async () => {
    server.down = true;
    const run = jest.fn().mockResolvedValue('ok');

    const outcome = await once(run, { failOpen: true });

    expect(outcome).toEqual({ kind: 'ran', result: 'ok' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('still returns the result when it cannot be stored after the call ran', async () => {
    const run = jest.fn(() => {
      server.down = true;
      return Promise.resolve('ran');
    });

    await expect(once(run)).resolves.toEqual({ kind: 'ran', result: 'ran' });
  });

  it('runs without a record when the call has no id to key it by', async () => {
    const run = jest.fn().mockResolvedValue('ok');

    await once(run, {}, { conversationId: 'c1', toolCallId: '' });
    await once(run, {}, { conversationId: '', toolCallId: 't1' });

    expect(run).toHaveBeenCalledTimes(2);
    expect(server.read('agents:idem::t1')).toBeNull();
  });
});
