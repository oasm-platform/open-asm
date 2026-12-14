/**
 * Events the browser may receive over `GET /events/stream`.
 *
 * ALLOWLIST, not a denylist: the bridge stream also carries API key rotations,
 * permission changes and audit exports, and a new catalog leaf must not reach
 * every open tab just because someone declared it. To expose more, add an
 * exact name (`job.completed`) or a whole domain (`job.*`) here.
 *
 * `notification.*` covers `notification.created`, the per-user push emitted
 * when an in-app notification row is written (it is not a bridge event).
 */
export const CLIENT_EVENTS = [
  'notification.*',
  'worker.*',
  'target.*',
  'workflow.*',
] as const;

/**
 * Events that reach ONLY the connection of the user named in `data.actor.id`,
 * on the event's workspace: they point at data private to that user (a
 * conversation), and even its id must not reach other members. Checked before
 * {@link CLIENT_EVENTS}, so allowlisting their domain can never broadcast them.
 */
export const OWNER_ONLY_EVENTS: readonly string[] = [
  'agent.http_requests.recorded',
  'agent.exploration.updated',
  'agent.operator.question',
];

/**
 * Events pushed to ONE user over `events:user:<userId>` instead of the bus,
 * because they have no workspace: a global worker joining (or rejoining)
 * with a join key that admin issued. Only these names are forwarded.
 */
export const USER_PUSH_EVENTS: readonly string[] = [
  'worker.joined',
  'worker.rejoined',
];

/** Name of the push emitted for a newly delivered in-app notification. */
export const NOTIFICATION_CREATED = 'notification.created';

/**
 * What a client receives: a pointer to what changed, never the payload.
 *
 * The envelope carries actor email, source IP, before/after diffs and
 * free-form payloads that the REST endpoints filter by permission. Sending
 * only ids makes the client refetch through those endpoints, so the stream
 * can never show more than the reader is allowed to see.
 */
export interface ClientEvent {
  /** CloudEvents id (or notification id); unique per event. */
  id: string;
  /** Event name, e.g. `worker.joined`. */
  type: string;
  /** ISO timestamp of when it happened, when known. */
  time?: string;
  resourceType?: string;
  resourceId?: string;
  /**
   * Public id of the one-time join key a new worker used (`worker.joined`
   * only). An opaque alias — never the key itself — so the console dialog
   * that issued the key can recognize its own worker.
   */
  joinKeyId?: string;
}

/**
 * Decodes a user push (`events:user:<userId>`) into a {@link ClientEvent}, or
 * undefined when it is malformed or not in {@link USER_PUSH_EVENTS}. Only the
 * `ClientEvent` fields that are strings are kept, so nothing else a publisher
 * puts in the message can reach the browser.
 */
export function toUserPushEvent(raw: string): ClientEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;

  const message = parsed as Record<string, unknown>;
  const { id, type } = message;
  if (typeof id !== 'string' || !id) return undefined;
  if (typeof type !== 'string' || !USER_PUSH_EVENTS.includes(type)) {
    return undefined;
  }

  const event: ClientEvent = { id, type };
  for (const field of [
    'time',
    'resourceType',
    'resourceId',
    'joinKeyId',
  ] as const) {
    const value = message[field];
    if (typeof value === 'string') event[field] = value;
  }
  return event;
}

/** True when `name` matches an entry of {@link CLIENT_EVENTS}. */
export function isClientEvent(
  name: string,
  allowlist: readonly string[] = CLIENT_EVENTS,
): boolean {
  return allowlist.some((pattern) =>
    pattern.endsWith('.*')
      ? name.startsWith(pattern.slice(0, -1))
      : name === pattern,
  );
}
