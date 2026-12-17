import { AuditOutcome } from '@/common/enums/enum';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import type { EventBridgeService } from './event-bridge.service';
import { EVENT_CATALOG } from '../contracts/event-catalog';
import { EventPublishInterceptor } from './event-publish.interceptor';
import type { PublishEventConfig } from './publish-event.decorator';

/**
 * The interceptor is the ONLY place a request becomes an event, so its contract
 * is what keeps the audit trail trustworthy:
 *
 *  - an event with no resolvable workspace is SKIPPED, never written with a
 *    sentinel (that is what lets consumers filter by workspace without decoding
 *    `data`, and what keeps `audit_events.workspace_id` NOT NULL);
 *  - a request with no identity produces no event;
 *  - a failing request still emits, with `outcome: failure`, and the original
 *    error is what reaches the client;
 *  - a buggy extractor skips the event instead of turning a 200 into a 500.
 *
 * Run: task api:test:one SPEC=src/modules/event-bridge/publishing/event-publish.interceptor.spec.ts
 */
describe('EventPublishInterceptor', () => {
  const WORKSPACE = '11111111-1111-4111-8111-111111111111';

  let publish: jest.Mock;
  let publishSafely: jest.Mock;
  let reflector: Reflector;
  let interceptor: EventPublishInterceptor;

  const makeRequest = (
    overrides: Partial<RequestWithMetadata> = {},
  ): RequestWithMetadata =>
    ({
      headers: {},
      params: {},
      body: {},
      requestId: 'req-1',
      session: { userId: 'u-1' },
      user: { id: 'u-1', name: 'Alice', email: 'a@example.com' },
      workspaceId: WORKSPACE,
      ...overrides,
    }) as unknown as RequestWithMetadata;

  /** Context carrying `config` as handler metadata; null config ⇒ pass-through. */
  const contextFor = (
    config: (PublishEventConfig & { event: unknown }) | null,
    req: RequestWithMetadata,
  ) =>
    ({
      getHandler: () => handler,
      switchToHttp: () => ({ getRequest: () => req }),
    }) as never;

  const handler = () => undefined;

  /** Runs the interceptor over a handler that succeeds with `result`. */
  const run = async (
    config: (PublishEventConfig & { event: unknown }) | null,
    result: unknown,
    req: RequestWithMetadata = makeRequest(),
  ): Promise<unknown> => {
    jest.spyOn(reflector, 'get').mockReturnValue(config);
    return lastValueFrom(
      interceptor.intercept(contextFor(config, req), { handle: () => of(result) }),
    );
  };

  /**
   * Runs the interceptor over a handler that THROWS. Returns the error that
   * reached the caller: the failure event must never replace it.
   */
  const runFailing = async (
    config: (PublishEventConfig & { event: unknown }) | null,
    thrown: unknown,
    req: RequestWithMetadata = makeRequest(),
  ): Promise<unknown> => {
    jest.spyOn(reflector, 'get').mockReturnValue(config);
    return lastValueFrom(
      interceptor.intercept(contextFor(config, req), {
        handle: () => throwError(() => thrown),
      }),
    ).catch((error: unknown) => error);
  };

  /** The envelope handed to the bridge for the most recent publish. */
  const published = (): Record<string, unknown> => {
    const call = publish.mock.calls.at(-1) ?? publishSafely.mock.calls.at(-1);
    return (call?.[1] ?? {}) as Record<string, unknown>;
  };

  beforeEach(() => {
    publish = jest.fn().mockResolvedValue('1-0');
    publishSafely = jest.fn().mockResolvedValue('1-0');
    reflector = new Reflector();
    interceptor = new EventPublishInterceptor(reflector, {
      publish,
      publishSafely,
    } as unknown as EventBridgeService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('pass-through', () => {
    it('does nothing for a handler without @PublishEvent', async () => {
      await run(null, { id: 'x' });
      expect(publish).not.toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });
  });

  describe('workspace resolution', () => {
    it('publishes with the request workspaceId', async () => {
      await run({ event: EVENT_CATALOG.target.created }, { id: 't-1' });
      expect(published()).toMatchObject({ workspaceId: WORKSPACE });
    });

    it('falls back to the config extractor when no request workspace exists', async () => {
      // workspace.created: the workspace is created BY the call, so there is
      // no request workspace to read.
      await run(
        {
          event: EVENT_CATALOG.workspace.created,
          workspaceId: (r) => (r as { id?: string })?.id,
        },
        { id: WORKSPACE },
        makeRequest({ workspaceId: undefined }),
      );
      expect(published()).toMatchObject({ workspaceId: WORKSPACE });
    });

    it('SKIPS the event when no workspace can be resolved', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        makeRequest({ workspaceId: undefined }),
      );
      expect(publish).not.toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });
  });

  describe('identity', () => {
    it('skips the event for a request with neither session nor api key', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        makeRequest({ session: undefined, user: undefined }),
      );
      expect(publish).not.toHaveBeenCalled();
    });

    const RAW_TOKEN = `oasm_${'a'.repeat(12)}_${'B'.repeat(43)}`;
    const apiKeyRequest = (
      overrides: Partial<RequestWithMetadata> = {},
    ): RequestWithMetadata =>
      makeRequest({
        session: undefined,
        headers: {
          'x-oasm-api-key': RAW_TOKEN,
          authorization: `Bearer ${RAW_TOKEN}`,
        },
        apiKey: {
          apiKeyId: 'key-uuid',
          publicId: 'a'.repeat(12),
          name: 'CI scanner',
          workspaceId: WORKSPACE,
          memberId: 'm-1',
          userId: 'u-1',
          scopes: ['target.write'],
        },
        ...overrides,
      });

    it('attributes an API-key request to the key owner as api_key', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        apiKeyRequest(),
      );
      expect(published()).toMatchObject({
        actor: {
          type: 'api_key',
          id: 'u-1',
          name: 'Alice (API key CI scanner)',
          email: 'a@example.com',
        },
        metadata: { keyId: 'key-uuid', keyPublicId: 'a'.repeat(12) },
      });
    });

    it('never puts the raw token, or any token-looking string, in the envelope', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        apiKeyRequest(),
      );
      const serialized = JSON.stringify(published());
      expect(serialized).not.toContain(RAW_TOKEN);
      expect(serialized).not.toMatch(/oasm_[0-9A-Za-z]{12}_[0-9A-Za-z]{43}/);
    });

    it('does not attribute a request that only carries a raw API key header', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        makeRequest({
          session: undefined,
          user: undefined,
          headers: { 'x-oasm-api-key': RAW_TOKEN },
        }),
      );
      expect(publish).not.toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });
  });

  describe('envelope', () => {
    it('carries outcome success on the happy path', async () => {
      await run({ event: EVENT_CATALOG.target.created }, { id: 't-1' });
      expect(published()).toMatchObject({ outcome: AuditOutcome.Success });
    });

    it('builds a subject the consumer can filter on without decoding data', async () => {
      await run(
        {
          event: EVENT_CATALOG.target.created,
          resourceId: (r) => (r as { id?: string })?.id,
        },
        { id: 't-1' },
      );
      const call = publish.mock.calls.at(-1);
      expect(call?.[2]).toMatchObject({
        subject: `workspace:${WORKSPACE}/target:t-1`,
      });
    });

    it('lets the config override the subject', async () => {
      await run(
        {
          event: EVENT_CATALOG.target.created,
          subject: () => 'custom',
        },
        { id: 't-1' },
      );
      expect(publish.mock.calls.at(-1)?.[2]).toMatchObject({
        subject: 'custom',
      });
    });
  });

  describe('skipWhen', () => {
    it('publishes nothing when the predicate says the result is a no-op', async () => {
      await run(
        { event: EVENT_CATALOG.target.created, skipWhen: () => true },
        { id: 't-1' },
      );
      expect(publish).not.toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });

    it('publishes normally when the predicate says no, and passes it the result', async () => {
      const skipWhen = jest.fn().mockReturnValue(false);
      await run({ event: EVENT_CATALOG.target.created, skipWhen }, { id: 't-1' });
      expect(skipWhen).toHaveBeenCalledWith({ id: 't-1' });
      expect(published()).toMatchObject({ outcome: AuditOutcome.Success });
    });

    it('is not consulted for a failed request: a failure is always audited', async () => {
      const skipWhen = jest.fn().mockReturnValue(true);
      await runFailing(
        { event: EVENT_CATALOG.target.created, skipWhen },
        new Error('boom'),
      );
      expect(skipWhen).not.toHaveBeenCalled();
      expect(published()).toMatchObject({ outcome: AuditOutcome.Failure });
    });

    it('skips the publish, without failing the request, when the predicate throws', async () => {
      const result = await run(
        {
          event: EVENT_CATALOG.target.created,
          skipWhen: () => {
            throw new Error('bad predicate');
          },
        },
        { id: 't-1' },
      );
      expect(result).toEqual({ id: 't-1' });
      expect(publish).not.toHaveBeenCalled();
    });

    it('still extracts nothing from an undefined result on the failure path', async () => {
      const metadata = jest.fn().mockReturnValue({ k: 'v' });
      await runFailing(
        { event: EVENT_CATALOG.target.created, metadata },
        new Error('boom'),
      );
      expect(metadata).toHaveBeenCalledWith({}, undefined);
    });
  });

  describe('fanOut', () => {
    const keys = [
      { id: 'k-1', publicId: 'pub1', name: 'One' },
      { id: 'k-2', publicId: 'pub2', name: 'Two' },
    ];
    const config = (fanOut: PublishEventConfig['fanOut']) => ({
      event: EVENT_CATALOG.api_key.disabled,
      fanOut,
      resourceId: (item: unknown) => (item as { id?: string } | undefined)?.id,
      metadata: (_body: unknown, item: unknown) =>
        item ? { keyId: (item as { id: string }).id } : undefined,
    });

    it('publishes one event per item, each extracted from its own item', async () => {
      await run(config(() => keys), { count: 2 });
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls.map((call: unknown[]) => call[1])).toEqual([
        expect.objectContaining({
          resourceId: 'k-1',
          metadata: { keyId: 'k-1' },
          outcome: AuditOutcome.Success,
        }),
        expect.objectContaining({
          resourceId: 'k-2',
          metadata: { keyId: 'k-2' },
          outcome: AuditOutcome.Success,
        }),
      ]);
    });

    it('hands the whole handler result to fanOut', async () => {
      const fanOut = jest.fn().mockReturnValue([]);
      await run(config(fanOut), { count: 2 });
      expect(fanOut).toHaveBeenCalledWith({ count: 2 });
    });

    it('keeps the request context on every event', async () => {
      await run(
        config(() => keys),
        { count: 2 },
        makeRequest({ headers: { 'user-agent': 'jest/1' }, requestId: 'req-9' }),
      );
      for (const call of publish.mock.calls) {
        expect(call[1]).toMatchObject({
          workspaceId: WORKSPACE,
          actor: expect.objectContaining({ id: 'u-1' }),
          userAgent: 'jest/1',
          requestId: 'req-9',
        });
      }
    });

    it('publishes nothing when fanOut returns no items', async () => {
      await run(config(() => []), { count: 0 });
      expect(publish).not.toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });

    it('is not consulted for a failed request, which publishes once as a failure', async () => {
      const fanOut = jest.fn().mockReturnValue(keys);
      await runFailing(config(fanOut), new Error('boom'));
      expect(fanOut).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledTimes(1);
      expect(published()).toMatchObject({ outcome: AuditOutcome.Failure });
    });

    it('skips the publish, without failing the request, when fanOut throws', async () => {
      const result = await run(
        config(() => {
          throw new Error('bad fanOut');
        }),
        { count: 2 },
      );
      expect(result).toEqual({ count: 2 });
      expect(publish).not.toHaveBeenCalled();
    });

    it('keeps publishing the other items when one extractor throws', async () => {
      await run(
        {
          ...config(() => keys),
          metadata: (_body: unknown, item: unknown) => {
            if ((item as { id: string }).id === 'k-1') throw new Error('bad');
            return { keyId: 'k-2' };
          },
        },
        { count: 2 },
      );
      expect(publish).toHaveBeenCalledTimes(1);
      expect(published()).toMatchObject({ resourceId: 'k-2' });
    });
  });

  describe('client-supplied headers', () => {
    const withHeaders = (headers: Record<string, unknown>) =>
      makeRequest({ headers: headers as never });

    it.each(['req-1234', 'a.b_c:d-e', 'A'.repeat(128)])(
      'keeps the correlation id %s',
      async (id) => {
        await run(
          { event: EVENT_CATALOG.target.created },
          { id: 't-1' },
          withHeaders({ 'x-correlation-id': id }),
        );
        expect(published()).toMatchObject({ correlationId: id });
      },
    );

    it.each([
      ['has a space', 'a b'],
      ['has a newline', 'abc\ndef'],
      ['is longer than 128', 'A'.repeat(129)],
      ['has a quote', 'a"b'],
      ['is empty', ''],
      ['is an array', ['a', 'b']],
    ])('omits a correlation id that %s', async (_label, id) => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        withHeaders({ 'x-correlation-id': id }),
      );
      expect(published()).not.toHaveProperty('correlationId');
    });

    it('caps the user agent at 512 characters', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        withHeaders({ 'user-agent': 'Mozilla/5.0 ' + 'x '.repeat(400) }),
      );
      expect((published().userAgent as string).length).toBe(512);
    });

    it('masks a user agent that carries an API key token', async () => {
      const token = `oasm_${'a'.repeat(12)}_${'B'.repeat(43)}`;
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        withHeaders({ 'user-agent': `curl/8 ${token}` }),
      );
      expect(published().userAgent).toBe('***');
      expect(JSON.stringify(published())).not.toContain(token);
    });

    it('keeps an ordinary user agent as it is', async () => {
      await run(
        { event: EVENT_CATALOG.target.created },
        { id: 't-1' },
        withHeaders({ 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)' }),
      );
      expect(published().userAgent).toBe('Mozilla/5.0 (X11; Linux x86_64)');
    });
  });

  describe('persistence policy', () => {
    it('uses the throwing publish for a persist:true event', async () => {
      // Losing an audit row silently is the failure mode the plan rejects.
      await run({ event: EVENT_CATALOG.target.created }, { id: 't-1' });
      expect(publish).toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });

    it('uses the best-effort publish for a persist:false event', async () => {
      await run({ event: EVENT_CATALOG.asset.discovered }, { id: 'a-1' });
      expect(publishSafely).toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });
  });

  describe('extractor safety', () => {
    it('skips the event when an extractor throws', async () => {
      await run(
        {
          event: EVENT_CATALOG.target.created,
          changes: () => {
            throw new Error('bad extractor');
          },
        },
        { id: 't-1' },
      );
      expect(publish).not.toHaveBeenCalled();
    });
  });

  describe('unknown event names', () => {
    it('never publishes a name the catalog does not declare', async () => {
      await run({ event: 'job.startd' }, { id: 'j-1' });
      expect(publish).not.toHaveBeenCalled();
      expect(publishSafely).not.toHaveBeenCalled();
    });
  });

  describe('failure path', () => {
    // The audit trail records failed attempts today (the old interceptor caught
    // 4xx/5xx), so the wrap must keep emitting on the way out.
    it('emits with outcome failure when the handler throws', async () => {
      await runFailing(
        { event: EVENT_CATALOG.target.created },
        new Error('boom'),
      );
      expect(published()).toMatchObject({ outcome: AuditOutcome.Failure });
    });

    it('rethrows the original error so the client still sees it', async () => {
      const error = new Error('boom');
      const caught = await runFailing(
        { event: EVENT_CATALOG.target.created },
        error,
      );
      expect(caught).toBe(error);
    });

    it('falls back to the route param when the extractor cannot resolve a resource', async () => {
      const req = makeRequest({
        params: { id: 't-9' },
        body: undefined,
      });
      await runFailing({ event: EVENT_CATALOG.target.created }, new Error('boom'), req);
      expect(published()).toMatchObject({ resourceId: 't-9' });
    });

    it('uses the route param on success only for handlers that opt in', async () => {
      const req = makeRequest({ params: { id: 'a-1' }, body: undefined });
      await run({ event: EVENT_CATALOG.artifact.deleted }, { message: 'ok' }, req);
      expect(published()).not.toHaveProperty('resourceId');

      publishSafely.mockClear();
      await run(
        { event: EVENT_CATALOG.artifact.deleted, resourceIdFromRoute: true },
        { message: 'ok' },
        req,
      );
      expect(published()).toMatchObject({ resourceId: 'a-1' });
    });
  });

  describe('secret redaction', () => {
    // The load-bearing security case. A published event is TRANSPORT: it sits
    // in Redis and is forwarded verbatim to customer webhooks by the
    // integrations lane. A credential that reaches `publish` has therefore left
    // the trust boundary, so redaction has to happen before the call, not in
    // one of the sinks.
    it('strips a credential key from metadata', async () => {
      await run(
        {
          event: EVENT_CATALOG.integration.settings.updated,
          metadata: () => ({ name: 'Jira', apiToken: 'ghp_realtoken0123456789' }),
        },
        { id: 'i-1' },
      );

      const written = published().metadata as Record<string, unknown>;
      expect(written).toEqual({ name: 'Jira' });
    });

    it('masks a credential pasted under an innocuous key', async () => {
      await run(
        {
          event: EVENT_CATALOG.integration.settings.updated,
          changes: () => ({ note: { after: 'sk-live-abcdef123456' } }),
        },
        { id: 'i-1' },
      );

      expect(published().changes).toEqual({ note: { after: '***' } });
    });

    it('redacts nested payloads, not just the top level', async () => {
      await run(
        {
          event: EVENT_CATALOG.integration.settings.updated,
          payload: () => ({
            config: { name: 'Jira', credentials: { password: 'hunter2' } },
          }),
        },
        { id: 'i-1' },
      );

      expect(published().payload).toEqual({ config: { name: 'Jira' } });
    });

    it('leaves ordinary data untouched', async () => {
      await run(
        {
          event: EVENT_CATALOG.integration.settings.updated,
          metadata: () => ({ count: 3, target: 'example.com' }),
        },
        { id: 'i-1' },
      );

      expect(published().metadata).toEqual({ count: 3, target: 'example.com' });
    });
  });

  describe('redis failures', () => {
    it('does not let a publish failure change the response', async () => {
      // The publish is fire-and-forget from the caller's perspective: a Redis
      // outage must not turn a successful request into a 500.
      publish.mockRejectedValue(new Error('ECONNREFUSED'));
      const result = await run({ event: EVENT_CATALOG.target.created }, { id: 't-1' });
      expect(result).toEqual({ id: 't-1' });
    });
  });
});