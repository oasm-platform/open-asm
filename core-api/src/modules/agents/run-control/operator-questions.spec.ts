import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { Logger } from '@nestjs/common';
import { APPROVAL_TIMEOUT_MS } from '../agents.approvals';
import { FakeRedisServer, type FakeRedisNode } from './fake-redis.testing';
import { OperatorQuestionsService } from './operator-questions';

const OWNER = { workspaceId: 'w1', userId: 'u1', conversationId: 'c1' };
const SECRET = 'otp-482913';

/** The fake has no set listing: give it the two commands the index needs */
function withSets(node: FakeRedisNode, server: FakeRedisServer): FakeRedisNode {
  Object.assign(node.cacheClient, {
    smembers: (key: string) => Promise.resolve([...server.setOf(key)]),
    srem: (key: string, member: string) => Promise.resolve(server.setOf(key).delete(member) ? 1 : 0),
  });
  return node;
}

function setup() {
  const server = new FakeRedisServer();
  const publishSafely = jest.fn().mockResolvedValue(undefined);
  const make = () => {
    const node = withSets(server.connect(), server);
    const published: Array<{ channel: string; message: string }> = [];
    const publish = node.publish.bind(node);
    node.publish = (channel: string, message: string) => {
      published.push({ channel, message });
      return publish(channel, message);
    };
    const service = new OperatorQuestionsService(node as never, { publishSafely } as never);
    return { node, service, published };
  };
  return { server, make, publishSafely };
}

const ask = (service: OperatorQuestionsService, over: Record<string, unknown> = {}) =>
  service.ask({
    ...OWNER,
    question: 'What is the OTP sent to the admin phone?',
    kind: 'otp',
    sensitive: true,
    ...over,
  } as never);

/** The id of the question that was just asked, read off its SSE part */
function askedId(published: Array<{ channel: string; message: string }>): string {
  const part = published
    .map((p) => JSON.parse(p.message) as { type: string; data: { id: string } })
    .find((p) => p.type === 'data-operator-question');
  if (!part) throw new Error('no question published');
  return part.data.id;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('OperatorQuestionsService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('records the prompt in Redis for the approval window and tells the stream and the owner', async () => {
    const { server, make, publishSafely } = setup();
    const a = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    const id = askedId(a.published);
    const raw = server.read(`agents:operator:pending:${id}`);
    expect(JSON.parse(raw as string)).toMatchObject({ ...OWNER, kind: 'otp', sensitive: true });
    expect(a.published[0].channel).toBe('agents:exploration:chan:c1');
    expect(JSON.parse(a.published[0].message).data).toMatchObject({
      id,
      conversationId: 'c1',
      kind: 'otp',
      sensitive: true,
      question: 'What is the OTP sent to the admin phone?',
    });
    expect(publishSafely).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'agent.operator.question' }),
      expect.objectContaining({
        workspaceId: 'w1',
        actor: expect.objectContaining({ id: 'u1' }),
        resourceType: 'conversation',
        resourceId: 'c1',
      }),
    );
    await a.service.answer(id, 'w1', 'u1', SECRET);
    await waiting;
    await a.service.onModuleDestroy();
  });

  it('hands the answer to the waiting worker', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    await a.service.answer(askedId(a.published), 'w1', 'u1', SECRET);
    await expect(waiting).resolves.toEqual({ answered: true, answer: SECRET });
    await a.service.onModuleDestroy();
  });

  it('is answered from another API instance', async () => {
    const { make } = setup();
    const a = make();
    const b = make();
    await a.service.onModuleInit();
    await b.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    await b.service.answer(askedId(a.published), 'w1', 'u1', 'blue');
    await expect(waiting).resolves.toEqual({ answered: true, answer: 'blue' });
    await a.service.onModuleDestroy();
    await b.service.onModuleDestroy();
  });

  it('settles on the first answer only', async () => {
    const { make } = setup();
    const a = make();
    const b = make();
    await a.service.onModuleInit();
    await b.service.onModuleInit();
    const waiting = ask(a.service, { sensitive: false, kind: 'decision' });
    await flush();
    const id = askedId(a.published);
    await Promise.all([a.service.answer(id, 'w1', 'u1', 'first'), b.service.answer(id, 'w1', 'u1', 'second')]);
    await expect(waiting).resolves.toEqual({ answered: true, answer: 'first' });
    await a.service.onModuleDestroy();
    await b.service.onModuleDestroy();
  });

  it('is not found for anyone but the owner, in any workspace', async () => {
    const { make } = setup();
    const a = make();
    const b = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    const id = askedId(a.published);
    await expect(b.service.answer(id, 'w1', 'u2', SECRET)).rejects.toThrow(NotFoundError);
    await expect(b.service.answer(id, 'w2', 'u1', SECRET)).rejects.toThrow(NotFoundError);
    await expect(b.service.answer('no-such-question', 'w1', 'u1', SECRET)).rejects.toThrow(NotFoundError);
    await a.service.answer(id, 'w1', 'u1', SECRET);
    await waiting;
    await a.service.onModuleDestroy();
  });

  it('answers { answered: false } after the approval window and drops the prompt', async () => {
    jest.useFakeTimers();
    try {
      const { server, make } = setup();
      const a = make();
      await a.service.onModuleInit();
      const waiting = ask(a.service);
      await jest.advanceTimersByTimeAsync(0);
      const id = askedId(a.published);
      await jest.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS + 1);
      await expect(waiting).resolves.toEqual({ answered: false, reason: 'timeout' });
      expect(server.read(`agents:operator:pending:${id}`)).toBeNull();
      await expect(a.service.answer(id, 'w1', 'u1', SECRET)).rejects.toThrow(NotFoundError);
      await a.service.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops waiting when the run is stopped', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const controller = new AbortController();
    const waiting = ask(a.service, { abortSignal: controller.signal });
    await flush();
    controller.abort();
    await expect(waiting).resolves.toEqual({ answered: false, reason: 'aborted' });
    await a.service.onModuleDestroy();
  });

  it('tells the stream when a question is resolved, without the answer', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    await a.service.answer(askedId(a.published), 'w1', 'u1', SECRET);
    await waiting;
    const resolved = a.published.find((p) => p.message.includes('data-operator-question-resolved'));
    expect(JSON.parse(resolved?.message ?? '{}').data).toMatchObject({ outcome: 'answered' });
    expect(resolved?.message).not.toContain(SECRET);
  });

  it('never stores or logs a sensitive answer', async () => {
    const { server, make } = setup();
    const a = make();
    const b = make();
    await a.service.onModuleInit();
    await b.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    const id = askedId(a.published);
    await b.service.answer(id, 'w1', 'u1', SECRET);
    await waiting;
    expect(server.read(`agents:operator:pending:${id}`)).toBeNull();
    expect(server.read(`agents:operator:decided:${id}`)).not.toContain(SECRET);
    const logged = [Logger.prototype.warn, Logger.prototype.log, Logger.prototype.error].flatMap((fn) =>
      (fn as jest.Mock).mock.calls.map((c) => JSON.stringify(c)),
    );
    expect(logged.join('\n')).not.toContain(SECRET);
    // Nothing but the live answer message and the stream parts ever crossed the channels
    for (const { message } of [...a.published, ...b.published]) {
      if (message.includes('"type":"answer"')) continue;
      expect(message).not.toContain(SECRET);
    }
    await a.service.onModuleDestroy();
    await b.service.onModuleDestroy();
  });

  it('treats the answer to a code, captcha or credential as sensitive even when the caller says it is not', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service, { kind: 'credential', sensitive: false });
    await flush();
    const part = a.published
      .map((p) => JSON.parse(p.message) as { type: string; data: { sensitive: boolean } })
      .find((p) => p.type === 'data-operator-question');

    expect(part?.data.sensitive).toBe(true);
    await a.service.answer(askedId(a.published), 'w1', 'u1', 'x');
    await waiting;
  });

  it('keeps the spaces of a sensitive answer, and trims the options of a decision so each can be chosen', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const secret = ask(a.service, { kind: 'credential' });
    await flush();
    await a.service.answer(askedId(a.published), 'w1', 'u1', ' pa ss ');
    await expect(secret).resolves.toEqual({ answered: true, answer: ' pa ss ' });

    const b = make();
    await b.service.onModuleInit();
    const decision = ask(b.service, { kind: 'decision', sensitive: false, options: ['Yes ', ' No', 'Yes'] });
    await flush();
    const part = b.published
      .map((p) => JSON.parse(p.message) as { type: string; data: { options: string[] } })
      .find((p) => p.type === 'data-operator-question');
    expect(part?.data.options).toEqual(['Yes', 'No']);
    await b.service.answer(askedId(b.published), 'w1', 'u1', 'Yes');
    await expect(decision).resolves.toEqual({ answered: true, answer: 'Yes' });
  });

  it('refuses, for a decision with options, an answer that is not one of them', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service, { kind: 'decision', sensitive: false, options: ['yes', 'no'] });
    await flush();
    const id = askedId(a.published);
    await expect(a.service.answer(id, 'w1', 'u1', 'maybe')).rejects.toThrow(InvalidInputError);
    await a.service.answer(id, 'w1', 'u1', 'no');
    await expect(waiting).resolves.toEqual({ answered: true, answer: 'no' });
    await a.service.onModuleDestroy();
  });

  it('lists the pending questions of the owner for a conversation, without answers', async () => {
    const { make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const first = ask(a.service, { question: 'first?' });
    await flush();
    const second = ask(a.service, { question: 'second?', conversationId: 'c2' });
    await flush();
    const list = await a.service.listPending('w1', 'u1', 'c1');
    expect(list).toEqual([
      expect.objectContaining({ question: 'first?', conversationId: 'c1', kind: 'otp', sensitive: true }),
    ]);
    expect(Object.keys(list[0])).not.toContain('answer');
    await expect(a.service.listPending('w1', 'u2', 'c1')).resolves.toEqual([]);
    await a.service.answer(list[0].id, 'w1', 'u1', 'x');
    await first;
    await expect(a.service.listPending('w1', 'u1', 'c1')).resolves.toEqual([]);
    const other = await a.service.listPending('w1', 'u1', 'c2');
    await a.service.answer(other[0].id, 'w1', 'u1', 'y');
    await second;
    await a.service.onModuleDestroy();
  });

  it('ignores a message on the sync channel that is malformed or comes from another channel', async () => {
    const { server, make } = setup();
    const a = make();
    await a.service.onModuleInit();
    const waiting = ask(a.service);
    await flush();
    const id = askedId(a.published);
    const other = server.connect();
    await other.publish('agents:operator:sync', 'not json');
    await other.publish('agents:operator:sync', JSON.stringify({ from: 'x', type: 'answer', id, answer: 42 }));
    await other.publish('agents:operator:sync', JSON.stringify({ from: 'x', type: 'nope', id, answer: 'z' }));
    await flush();
    await a.service.answer(id, 'w1', 'u1', 'real');
    await expect(waiting).resolves.toEqual({ answered: true, answer: 'real' });
    await a.service.onModuleDestroy();
  });

  it('still waits, and is answered on its own instance, when Redis cannot store the prompt', async () => {
    const { server, make } = setup();
    const a = make();
    await a.service.onModuleInit();
    server.down = true;
    const waiting = ask(a.service);
    await flush();
    server.down = false;
    // The stream part could not be published either: ask Redis-free through the list is empty, so use the pending id
    const id = (a.service as unknown as { pending: Map<string, unknown> }).pending.keys().next().value as string;
    await a.service.answer(id, 'w1', 'u1', 'local');
    await expect(waiting).resolves.toEqual({ answered: true, answer: 'local' });
    await a.service.onModuleDestroy();
  });
});
