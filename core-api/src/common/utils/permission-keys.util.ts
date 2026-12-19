import { API_KEY_FORBIDDEN_SCOPES } from '../constants/app.constants';

/**
 * The rule every workspace permission check applies (WorkspacePermissionGuard
 * for HTTP routes, the agent tools for chat): `*` passes everything, a key
 * passes itself, and `{domain}.write` also passes `{domain}.read`.
 *
 * @returns the first required key the holder lacks, or null when all are held.
 */
export function firstMissingPermission(
  held: readonly string[],
  required: readonly string[],
): string | null {
  if (held.includes('*')) return null;
  for (const key of required) {
    if (held.includes(key)) continue;
    if (
      key.endsWith('.read') &&
      held.includes(`${key.slice(0, -'.read'.length)}.write`)
    ) {
      continue;
    }
    return key;
  }
  return null;
}

/**
 * Permissions an API key may use right now: its granted scopes limited to what
 * its owner holds at this moment. A `x.write` scope degrades to `x.read` when
 * the owner only keeps read. A scope in API_KEY_FORBIDDEN_SCOPES is dropped
 * (not degraded) even if the key was issued with it before the list grew, so
 * the result never contains `*` or any other forbidden key.
 */
export function effectivePermissions(
  ownerKeys: readonly string[],
  keyScopes: readonly string[],
): string[] {
  const effective = new Set<string>();
  for (const scope of keyScopes) {
    if (API_KEY_FORBIDDEN_SCOPES.includes(scope)) continue;
    if (firstMissingPermission(ownerKeys, [scope]) === null) {
      effective.add(scope);
      continue;
    }
    if (scope.endsWith('.write')) {
      const read = `${scope.slice(0, -'.write'.length)}.read`;
      if (firstMissingPermission(ownerKeys, [read]) === null) {
        effective.add(read);
      }
    }
  }
  return [...effective];
}
