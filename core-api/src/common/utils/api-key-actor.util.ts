import { UNKNOWN_USER_NAME } from '../constants/app.constants';
import type { RequestWithMetadata } from '../interfaces/app.interface';
import type { ApiKeyPrincipal } from '../interfaces/api-key-principal.interface';

/**
 * How a request made with an API key is described as an actor. The audit row
 * and the event envelope both build it here, so the two can never disagree.
 */

/**
 * `<owner name> (API key <key name>)` for a request authenticated by an API
 * key; undefined for any other request. The owner's name comes from
 * `request.user` (the key acts as its owner).
 */
export function apiKeyActorName(
  req: Pick<RequestWithMetadata, 'apiKey'> & {
    user?: { name?: string | null };
  },
): string | undefined {
  const principal = req.apiKey;
  return principal
    ? `${req.user?.name ?? UNKNOWN_USER_NAME} (API key ${principal.name})`
    : undefined;
}

/**
 * `keyId` / `keyPublicId` of the calling key; empty without one. Not named
 * `apiKey*`: redactSecrets drops any key matching /api.?key/. Never the token.
 */
export function apiKeyActorMetadata(
  principal: Pick<ApiKeyPrincipal, 'apiKeyId' | 'publicId'> | undefined,
): Record<string, string> {
  return principal
    ? { keyId: principal.apiKeyId, keyPublicId: principal.publicId }
    : {};
}
