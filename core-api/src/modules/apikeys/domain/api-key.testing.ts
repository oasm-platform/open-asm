import type { ApiKey } from './api-key.aggregate';

/**
 * Switches a key off in place, for specs and the in-memory repository: the
 * product never disables a loaded aggregate (the repository does it with one
 * conditional UPDATE), so the aggregate has no such method. Idempotent like
 * that UPDATE: a key that is already disabled keeps its first
 * `disabledAt`/`disabledByUserId`.
 *
 * @returns true when this call changed the key.
 */
export function disableForTest(
  apiKey: ApiKey,
  byUserId: string,
  now: Date,
): boolean {
  // The state is private on purpose; this is the one place that writes it directly
  const props = apiKey['props'];
  if (props.disabledAt) return false;
  props.disabledAt = now;
  props.disabledByUserId = byUserId;
  return true;
}
