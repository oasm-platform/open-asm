import { UNKNOWN_USER_NAME } from '@/common/constants/app.constants';
import { ApiKeyScopes } from '../domain/api-key-scopes';
import type { ApiKey } from '../domain/api-key.aggregate';
import type { ApiKeyDto } from '../dto/api-key.dto';
import type { KeyOwnerSummary } from './key-owner.port';

/**
 * The response shape of a key. `ownerKeys` are the owner's permission keys
 * read just now (null when the owner is no longer a member), so
 * `effectiveScopes` always reflects the present, never what the owner held
 * when the key was issued. `catalogKeys` are the permission keys that exist;
 * with the owner's keys they give `permissionType`, an inference from the
 * scopes (see `ApiKeyScopes.classify`): a key whose owner is gone is never
 * `all`. Carries no token and no hash; `lastChars` is only the last 3 characters of the secret.
 */
export function toApiKeyDto(
  apiKey: ApiKey,
  owner: KeyOwnerSummary | undefined,
  ownerKeys: readonly string[] | null,
  now: Date,
  catalogKeys: readonly string[],
): ApiKeyDto {
  const scopes = apiKey.scopes.toArray();
  const effectiveScopes = ownerKeys
    ? apiKey.effectivePermissions(ownerKeys).sort()
    : [];
  const effective = new Set(effectiveScopes);
  return {
    id: apiKey.id,
    name: apiKey.name,
    publicId: apiKey.publicId,
    lastChars: apiKey.lastChars,
    scopes,
    effectiveScopes,
    permissionType: ApiKeyScopes.classify(
      scopes,
      ownerKeys ? ApiKeyScopes.writePresetFor(ownerKeys, catalogKeys) : [],
    ),
    // Compared as sets: the order the scopes are stored in must not matter
    isDegraded:
      new Set(scopes).size !== effective.size ||
      scopes.some((scope) => !effective.has(scope)),
    status: apiKey.status(now),
    expiresAt: apiKey.expiresAt,
    lastUsedAt: apiKey.lastUsedAt,
    disabledAt: apiKey.disabledAt,
    createdAt: apiKey.createdAt,
    owner: {
      id: apiKey.ownerUserId,
      name: owner?.name ?? UNKNOWN_USER_NAME,
      image: owner?.image ?? null,
    },
  };
}
