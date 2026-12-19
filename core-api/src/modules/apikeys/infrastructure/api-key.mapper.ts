import { ApiKey } from '../domain/api-key.aggregate';
import { ApiKeyEntity } from '../entities/api-key.entity';

/**
 * Rebuilds the aggregate from a row. The row must come with `member.user.id`
 * (the repository joins it): the table stores the member, the aggregate also
 * knows the member's user.
 */
export function toApiKey(entity: ApiKeyEntity): ApiKey {
  const ownerUserId = entity.member?.user?.id;
  if (!ownerUserId) {
    throw new Error('API key row loaded without its owner');
  }
  return ApiKey.restore({
    id: entity.id,
    workspaceId: entity.workspaceId,
    ownerMemberId: entity.memberId,
    ownerUserId,
    name: entity.name,
    publicId: entity.publicId,
    secretHash: entity.secretHash,
    lastChars: entity.lastChars,
    scopes: entity.scopes,
    expiresAt: entity.expiresAt ?? null,
    lastUsedAt: entity.lastUsedAt ?? null,
    disabledAt: entity.disabledAt ?? null,
    disabledByUserId: entity.disabledById ?? null,
    createdAt: entity.createdAt,
  });
}

/** Exactly the columns of `api_keys`; the relations are left to the foreign keys. */
export function toApiKeyEntity(apiKey: ApiKey): ApiKeyEntity {
  const state = apiKey.snapshot();
  return Object.assign(new ApiKeyEntity(), {
    id: state.id,
    workspaceId: state.workspaceId,
    memberId: state.ownerMemberId,
    name: state.name,
    publicId: state.publicId,
    secretHash: state.secretHash,
    lastChars: state.lastChars,
    scopes: state.scopes,
    expiresAt: state.expiresAt,
    lastUsedAt: state.lastUsedAt,
    disabledAt: state.disabledAt,
    disabledById: state.disabledByUserId,
    createdAt: state.createdAt,
  });
}
