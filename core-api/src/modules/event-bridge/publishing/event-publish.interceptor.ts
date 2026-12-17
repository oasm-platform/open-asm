import { requestClientIp } from '@/common/config/trusted-proxies';
import { AuditActorType, AuditOutcome } from '@/common/enums/enum';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import type {
  CallHandler,
  ExecutionContext,
  NestInterceptor,
} from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, Observable, tap, throwError } from 'rxjs';
import { resolveEventName } from '../contracts/event-catalog';
import { EventBridgeService } from './event-bridge.service';
import type { EventEnvelopeData } from '../contracts/event-envelope';
import { isPersisted } from '../routing/event-policy';
import { PUBLISH_EVENT_KEY } from './publish-event.decorator';
import { redactSecrets } from './redact-secrets';
import { sanitizeCorrelationId, sanitizeUserAgent } from './request-headers';
import type { PublishEventConfig } from './publish-event.decorator';

type PublishEventMetadata = { event: unknown } & PublishEventConfig;

type ExtractResult =
  | {
      ok: true;
      /** The handler said this call changed nothing worth publishing. */
      skip?: boolean;
      changes?: EventEnvelopeData['changes'];
      metadata?: EventEnvelopeData['metadata'];
      payload?: unknown;
      resourceId?: string;
      subject?: string;
      workspaceId?: string;
    }
  | { ok: false };

/**
 * Global interceptor that turns `@PublishEvent` handlers into stream entries.
 *
 * Replaces the old AuditInterceptor: the audit trail is now a SINK over the
 * stream rather than a producer-side write, so there is exactly one publish per
 * handler instead of `auditSafely` + `publish`.
 *
 * The workspaceId resolution is deferred until the result is known: most
 * handlers get it from the request (set by WorkspacePermissionGuard), but
 * `workspace.created` has no request workspace yet, so the decorator supplies
 * `config.workspaceId(result)`. When neither resolves the publish is SKIPPED —
 * an event with no workspace cannot be attributed, and writing a sentinel would
 * break the "stream holds exactly one workspace" invariant consumers filter on.
 *
 * Fire-and-forget: the publish is awaited inside `tap` for `persist: true`
 * events (so a Redis outage fails the request rather than silently losing audit)
 * and best-effort for the rest (a lost scan-progress signal must not fail a
 * scan). Errors are caught here so no event path can break the response.
 *
 * Every user-supplied extractor runs exactly once, behind a try/catch: a buggy
 * extractor is logged and skips the publish for that call — it can never turn a
 * successful request into a 500, never double-invoke, and never write a bogus
 * failure row for a request that actually succeeded.
 */
@Injectable()
export class EventPublishInterceptor implements NestInterceptor {
  private readonly logger = new Logger(EventPublishInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly eventBridge: EventBridgeService,
  ) {}

  private extractSafely(
    config: PublishEventMetadata,
    body: unknown,
    args: unknown,
    result: unknown,
    outcome: AuditOutcome,
  ): ExtractResult {
    try {
      return {
        ok: true,
        // Only a success has a result to judge; a failed request is always published
        skip: outcome === AuditOutcome.Success && config.skipWhen?.(result) === true,
        changes: config.changes?.(body, result),
        metadata: config.metadata?.(body, result),
        payload: config.payload?.(args, result),
        resourceId: config.resourceId?.(result),
        subject: config.subject?.(result),
        workspaceId: config.workspaceId?.(result),
      };
    } catch (error) {
      this.logger.warn(
        `Event extractor failed for '${this.describe(config.event)}'; skipping the publish: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { ok: false };
    }
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const config = this.reflector.get<PublishEventMetadata>(
      PUBLISH_EVENT_KEY,
      context.getHandler(),
    );
    if (!config) {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<RequestWithMetadata>();
    const actor = this.resolveActor(req);
    if (!actor) {
      return next.handle();
    }

    return next.handle().pipe(
      tap((result) => {
        void this.emitSuccess(req, config, actor, result);
      }),
      catchError((error: unknown) => {
        void this.emit(req, config, actor, [req.body], undefined, AuditOutcome.Failure, error);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Publishes the event of a successful call: one envelope, or one per item
   * when the config fans out. The items go one after the other, so the stream
   * keeps their order. Never throws.
   */
  private async emitSuccess(
    req: RequestWithMetadata,
    config: PublishEventMetadata,
    actor: NonNullable<ReturnType<EventPublishInterceptor['resolveActor']>>,
    result: unknown,
  ): Promise<void> {
    if (!config.fanOut) {
      await this.emit(req, config, actor, [req.body], result, AuditOutcome.Success);
      return;
    }
    let items: unknown[];
    try {
      items = config.fanOut(result);
    } catch (error) {
      this.logger.warn(
        `Event fan-out failed for '${this.describe(config.event)}'; skipping the publish: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    for (const item of items) {
      await this.emit(req, config, actor, [req.body], item, AuditOutcome.Success);
    }
  }

  /**
   * Builds and publishes one envelope. Never throws: the caller awaits it from
   * a `tap`, where a rejection would surface as an unhandled rejection and,
   * on the failure path, could replace the original error the client must see.
   */
  private async emit(
    req: RequestWithMetadata,
    config: PublishEventMetadata,
    actor: NonNullable<ReturnType<EventPublishInterceptor['resolveActor']>>,
    args: unknown[],
    result: unknown,
    outcome: AuditOutcome,
    error?: unknown,
  ): Promise<void> {
    try {
      const name = resolveEventName(config.event as never);
      if (!name) {
        this.logger.error(
          `Refusing to publish undeclared event: ${this.describe(config.event)}`,
        );
        return;
      }

      const extract = this.extractSafely(config, req.body, args, result, outcome);
      if (!extract.ok || extract.skip) {
        return;
      }

      const workspaceId = req.workspaceId ?? extract.workspaceId;
      if (!workspaceId) {
        // No sentinel: an unattributable event is not an event. Skipped, not
        // defaulted — audit_events.workspace_id stays NOT NULL because of this.
        this.logger.warn(
          `No workspace resolved for '${name}'; skipping the publish`,
        );
        return;
      }

      const resourceType = config.resourceType ?? name.split('.')[0];
      // A failed request has no result to read an id from, so the route param is
      // the only thing that can still correlate the attempt to a resource — same
      // fallback the old audit interceptor used. Handlers whose result never
      // carries the id opt in to the same fallback on success.
      const resourceId =
        extract.resourceId ??
        (config.resourceIdFromRoute || outcome === AuditOutcome.Failure
          ? this.routeParamId(req)
          : undefined);
      const subject =
        extract.subject ??
        `workspace:${workspaceId}/${resourceType}${
          resourceId ? `:${resourceId}` : ''
        }`;
      const sourceIp = requestClientIp(req);
      // Both headers are client-supplied and end up in events and audit rows
      const userAgent = sanitizeUserAgent(req.headers?.['user-agent']);
      const correlationId = sanitizeCorrelationId(req.headers?.['x-correlation-id']);

      const data: EventEnvelopeData = {
        workspaceId,
        outcome,
        ...(actor ? { actor } : {}),
        resourceType,
        ...(resourceId ? { resourceId } : {}),
        // Redaction happens HERE, at the producer, not in the sinks. A stream entry
        // is TRANSPORT: it sits in Redis and every lane reads it, including the
        // integrations lane that forwards it to customer webhooks. Redacting
        // per sink would leave the plaintext in Redis and in every lane that did
        // not remember to scrub.
        ...(extract.changes ? { changes: redactSecrets(extract.changes) } : {}),
        ...(extract.metadata || req.apiKey
          ? {
              metadata: redactSecrets({
                ...extract.metadata,
                ...this.apiKeyMetadata(req),
              }),
            }
          : {}),
        ...(extract.payload !== undefined
          ? { payload: redactSecrets(extract.payload) }
          : {}),
        ...(sourceIp ? { sourceIp } : {}),
        ...(userAgent ? { userAgent } : {}),
        ...(req.requestId ? { requestId: req.requestId } : {}),
        ...(correlationId ? { correlationId } : {}),
      };

      if (isPersisted(name)) {
        await this.eventBridge.publish(name, data, { subject });
        return;
      }
      await this.eventBridge.publishSafely(name, data, { subject });
    } catch (publishError) {
      // `persist: true` throws on purpose (audit must not vanish silently) — log
      // it loudly, but never let the event path alter the request outcome.
      //
      // The label distinguishes WHICH branch failed. A bare outcome value reads
      // as "failed while succeeding", which sends you hunting in the wrong place
      // when the handler actually threw.
      this.logger.error(
        `Failed to publish '${this.describe(config.event)}' on the ${
          error ? 'handler-failure' : outcome
        } path: ${
          publishError instanceof Error ? publishError.stack : String(publishError)
        }`,
      );
    }
  }

  /**
   * First value of the `id` route param. The adapter types route params as
   * `Record<string, any>` and a repeated param arrives as an array, so the
   * value is narrowed instead of trusted.
   */
  private routeParamId(req: RequestWithMetadata): string | undefined {
    const params: Record<string, unknown> = req.params;
    const id: unknown = Array.isArray(params['id']) ? params['id'][0] : params['id'];
    return typeof id === 'string' ? id : undefined;
  }

  /**
   * Actor from the request: an API key principal (the key owner's id, named
   * "<user> (API key <key>)", actorType api_key), or a session user. Returns
   * null only when the request carries no identity at all — those calls are
   * left unevented rather than attributed to "system". The raw API key and
   * Authorization headers are never read: a bare header with no principal is
   * not an identity, and no token can reach the envelope this way.
   */
  private resolveActor(
    req: RequestWithMetadata,
  ): { type: AuditActorType; id?: string; name?: string; email?: string } | null {
    const principal = req.apiKey;
    const userId = req.user?.id ?? req.session?.userId;
    if (!principal && !userId) {
      return null;
    }

    const id = principal?.userId ?? userId;
    // A key is named after its owner and itself; a session after the user
    const name = principal
      ? `${req.user?.name ?? 'Unknown user'} (API key ${principal.name})`
      : req.user?.name;
    return {
      type: principal ? AuditActorType.ApiKey : AuditActorType.User,
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(req.user?.email ? { email: req.user.email } : {}),
    };
  }

  /**
   * keyId / keyPublicId of the calling key; empty for session requests. Not named
   * apiKey*: redactSecrets would drop those keys as credential field names.
   */
  private apiKeyMetadata(req: RequestWithMetadata): Record<string, string> {
    return req.apiKey
      ? { keyId: req.apiKey.apiKeyId, keyPublicId: req.apiKey.publicId }
      : {};
  }

  private describe(event: unknown): string {
    if (typeof event === 'string') return event;
    const name = (event as { name?: string } | undefined)?.name;
    return name ?? '<unknown>';
  }
}