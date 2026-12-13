const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long a claimed row stays invisible to other workers while it is processed. */
export const CLAIM_LEASE_MS = 10 * MINUTE_MS;
/** A row nothing observes any more is deleted once this old (counted from its last lookup). */
export const ORPHAN_GRACE_DAYS = 1;
/** Longest wait after repeated transient failures. */
export const MAX_BACKOFF_MS = DAY_MS;
/** Backoff jitter: up to this fraction is added to the wait. */
const BACKOFF_JITTER = 0.1;

export interface RefreshPolicy {
  /** A settled lookup is repeated after this many days. */
  refreshDays: number;
  /** Refreshes happen up to this many hours earlier, so a backfill does not expire at once. */
  jitterHours: number;
}

/**
 * Next refresh after a settled lookup: `refreshDays` minus up to
 * `jitterHours`. The jitter only subtracts, so no row is ever older than
 * `refreshDays` while the geo service is healthy.
 */
export function nextRefreshAfterSettled(now: Date, policy: RefreshPolicy, random: () => number): Date {
  const jitterMs = Math.floor(random() * policy.jitterHours * HOUR_MS);
  return new Date(now.getTime() + policy.refreshDays * DAY_MS - jitterMs);
}

/**
 * Next attempt after `failureCount` consecutive transient failures: 1, 2, 4...
 * minutes, at most 24 hours, with a little jitter.
 */
export function nextRefreshAfterFailure(now: Date, failureCount: number, random: () => number): Date {
  const exponent = Math.min(Math.max(failureCount - 1, 0), 20);
  const base = 2 ** exponent * MINUTE_MS;
  const delay = Math.min(Math.floor(base * (1 + BACKOFF_JITTER * random())), MAX_BACKOFF_MS);
  return new Date(now.getTime() + delay);
}
