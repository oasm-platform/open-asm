import { SetMetadata } from '@nestjs/common';
import type { AuditActorType } from '@/common/enums/enum';
import type { CatalogEvent } from '../contracts/event-catalog';

export const PUBLISH_EVENT_KEY = 'publish_event_key';

/**
 * Extractors for `@PublishEvent`.
 *
 * The shape is deliberately identical to the old `AuditLogConfig`: migrating a
 * call site is a rename of the decorator, not a rewrite of its config. Only the
 * CONSUMER at the end of the chain changed (audit row → stream entry).
 */
export interface PublishEventConfig {
  /** Fallback resourceType: `type.split('.')[0]` when omitted. */
  resourceType?: string;
  /** Extracts the resourceId from the handler's success result. */
  resourceId?: (result: unknown) => string | undefined;
  /**
   * Takes the resourceId from the `:id` route param on success too, for
   * handlers whose result does not carry it (downloads, deletes). A failed
   * request always falls back to it.
   */
  resourceIdFromRoute?: boolean;
  /**
   * Extracts the workspaceId from the handler's success result. Used by actions
   * where the workspace is created BY the call (`workspace.created`) — there is
   * no request workspaceId yet, and the engine skips the publish when neither
   * the ALS value nor this resolver yields one.
   */
  workspaceId?: (result: unknown) => string | undefined;
  /** Computes the before/after diff from the request body (+ result). */
  changes?: (
    body: unknown,
    result: unknown,
  ) => Record<string, { before?: unknown; after?: unknown }>;
  /**
   * Scalar context (counts, ids, enums). Never pass emails, tokens or keys —
   * values matching a secret pattern are redacted at publish time.
   */
  metadata?: (
    body: unknown,
    result: unknown,
  ) => Record<string, string | number | boolean | string[]> | undefined;
  /**
   * Actor for non-HTTP producers (BullMQ processor, scheduler, worker gRPC),
   * which have no request and therefore no ALS session. HTTP handlers get the
   * actor from the request automatically and do not set this.
   */
  actor?: (args: unknown, result: unknown) => { type: AuditActorType; id?: string };
  /**
   * Replaces the domain payload. Used by producers whose result is large or
   * shaped differently than the event wants to carry.
   */
  payload?: (args: unknown, result: unknown) => unknown;
  /** Overrides the auto-built `workspace:{wid}/{type}:{resourceId}` subject. */
  subject?: (result: unknown) => string | undefined;
  /**
   * Skips the publish when it returns true for the handler's success result,
   * for calls that may change nothing (disabling an already disabled key). Not
   * consulted when the request fails: a failure is always published. A
   * predicate that throws skips the publish, like any extractor.
   */
  skipWhen?: (result: unknown) => boolean;
  /**
   * For a handler that acts on several resources in one call (a bulk disable):
   * maps the success result to one item per affected resource, and the event is
   * published once per item, every other extractor receiving the ITEM where it
   * would receive the result. No items, nothing published. Every event keeps
   * the request's actor, ip, user agent and request id. Not consulted when the
   * request fails: that publishes a single failure event, extractors getting
   * `undefined`. A function that throws skips the publish, like any extractor.
   */
  fanOut?: (result: unknown) => unknown[];
}

/**
 * Marks a handler (or service method) as emitting one domain event. The engine
 * behind the decorator resolves workspaceId + actor, redacts secrets, stamps
 * the envelope, and writes a single stream entry — the producer never learns who
 * consumes it.
 *
 * @example
 * @PublishEvent(EVENT_CATALOG.target.created, {
 *   resourceId: (result) => (result as Target).id,
 *   changes: (body) => ({ value: { after: (body as CreateTargetDto).value } }),
 * })
 */
export function PublishEvent(
  event: CatalogEvent,
  config: PublishEventConfig = {},
): MethodDecorator {
  return SetMetadata(PUBLISH_EVENT_KEY, { event, ...config });
}