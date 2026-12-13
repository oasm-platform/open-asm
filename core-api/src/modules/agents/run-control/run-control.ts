/**
 * Which chat runs are in progress, across every API instance. A run executes
 * in the process that streams it; the others only need to know it exists and
 * to be able to stop it. Redis is the only backend: when it cannot be reached
 * a run is refused (fail closed) rather than started where nobody could stop it.
 */
export abstract class RunControl {
  /**
   * Registers the run so a later stop can find it from any instance;
   * supersedes any older run of the conversation (aborting it wherever it
   * runs). Rejects when the lease cannot be taken.
   */
  abstract register(
    conversationId: string,
    controller: AbortController,
  ): Promise<void>;

  /** Unregisters the run, but only if it is still this instance's current one. */
  abstract clear(
    conversationId: string,
    controller: AbortController,
  ): Promise<void>;

  /**
   * Aborts the conversation's run on whichever instance holds it. False when
   * there is none or a stop was already requested. The run stays registered
   * (so `isActive` stays true) until it has saved its stopped state and
   * cleared itself.
   */
  abstract abort(conversationId: string): Promise<boolean>;

  /**
   * True while a run of the conversation is in progress on any instance,
   * including the gaps between continuation iterations. Reads fall back to
   * this instance's own runs when Redis is unreachable.
   */
  abstract isActive(conversationId: string): Promise<boolean>;
}

/** The lease expires this long after the last renewal: how long a crashed run looks alive */
export const LEASE_TTL_MS = 30_000;
/** A live run renews its lease (and looks for a stop request) this often */
export const LEASE_RENEW_MS = 10_000;
/** A stop request outlives a lost pub/sub message by this long */
export const STOP_FLAG_TTL_S = 60;

export const RUN_STOP_CHANNEL = 'agents:run:stop';

export const leaseKey = (conversationId: string): string =>
  `agents:run:lease:${conversationId}`;
/** A stop request is for one run (its token), never for whatever run comes next */
export const stopKey = (conversationId: string, token: string): string =>
  `agents:run:stop:${conversationId}:${token}`;

/**
 * Renews the lease if this run still holds it (1), takes it back if it
 * expired in the meantime (2), or reports it lost to another run (0).
 */
export const LEASE_RENEW_SCRIPT = `
  local current = redis.call("GET", KEYS[1])
  if current == ARGV[1] then
    redis.call("PEXPIRE", KEYS[1], ARGV[2])
    return 1
  end
  if not current then
    redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2])
    return 2
  end
  return 0
`;

/** Deletes the lease only when this run owns it */
export const LEASE_RELEASE_SCRIPT = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  end
  return 0
`;
