/**
 * True when get-session failed without telling us whether the user is signed
 * in (5xx, gateway error, network down). Only a 401, or a successful answer
 * with no session, means signed out; anything else must not send the user to
 * /login. A refetch that fails keeps the previous session (better-auth leaves
 * `data` in place unless the status is 401), so that case is not a failure.
 */
export function isSessionLookupFailed(
  session: unknown,
  error: unknown,
): boolean {
  if (session || !error) return false;
  // A network failure leaves the thrown error itself, with no status.
  return (error as { status?: unknown }).status !== 401;
}
