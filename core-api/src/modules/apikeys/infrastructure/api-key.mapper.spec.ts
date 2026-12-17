import type { WorkspaceMembers } from '../../workspaces/entities/workspace-members.entity';
import { ApiKey } from '../domain/api-key.aggregate';
import { disableForTest } from '../domain/api-key.testing';
import { ApiKeyEntity } from '../entities/api-key.entity';
import { toApiKey, toApiKeyEntity } from './api-key.mapper';

const NOW = new Date('2026-06-01T12:00:00Z');

const issued = () =>
  ApiKey.issue(
    {
      workspaceId: 'ws-1',
      ownerMemberId: 'member-1',
      ownerUserId: 'user-1',
      name: 'CI',
      scopes: ['asset.write', 'target.read'],
      expiresAt: new Date('2026-07-01T00:00:00Z'),
    },
    ['*'],
    ['asset.read', 'asset.write', 'target.read'],
    NOW,
  ).apiKey;

describe('api key mapper', () => {
  it('maps an aggregate to exactly the columns of api_keys', () => {
    const apiKey = issued();

    const entity = toApiKeyEntity(apiKey);

    expect(entity).toBeInstanceOf(ApiKeyEntity);
    expect({ ...entity }).toEqual({
      id: apiKey.id,
      workspaceId: 'ws-1',
      memberId: 'member-1',
      name: 'CI',
      publicId: apiKey.publicId,
      secretHash: apiKey.secretHash,
      lastChars: apiKey.lastChars,
      scopes: ['asset.write', 'target.read'],
      expiresAt: new Date('2026-07-01T00:00:00Z'),
      lastUsedAt: null,
      disabledAt: null,
      disabledById: null,
      createdAt: NOW,
    });
  });

  it('round-trips through the entity without losing a field', () => {
    const apiKey = issued();
    disableForTest(apiKey, 'admin-1', new Date('2026-06-02T00:00:00Z'));
    const row = toApiKeyEntity(apiKey);
    // The repository joins the member's user id; the table has no user column
    row.member = { user: { id: 'user-1' } } as WorkspaceMembers;

    const back = toApiKey(row);

    expect(back.snapshot()).toEqual(apiKey.snapshot());
  });

  it('maps a disabled key and who disabled it, both ways', () => {
    const at = new Date('2026-06-02T00:00:00Z');
    const entity = Object.assign(new ApiKeyEntity(), {
      id: 'k-1',
      workspaceId: 'ws-1',
      memberId: 'member-1',
      name: 'n',
      publicId: 'abcdefghijkl',
      secretHash: 'f'.repeat(64),
      lastChars: 'abc',
      scopes: ['asset.read'],
      expiresAt: null,
      lastUsedAt: null,
      disabledAt: at,
      disabledById: 'admin-1',
      createdAt: NOW,
      member: { user: { id: 'user-9' } },
    });

    const apiKey = toApiKey(entity);

    expect(apiKey.disabledAt).toEqual(at);
    expect(apiKey.disabledByUserId).toBe('admin-1');
    expect(toApiKeyEntity(apiKey)).toMatchObject({ disabledAt: at, disabledById: 'admin-1' });
  });

  it('refuses a row loaded without its owner instead of guessing one', () => {
    const row = toApiKeyEntity(issued());

    expect(() => toApiKey(row)).toThrow('API key row loaded without its owner');
  });

  it('rebuilds a stored row, owner user id included', () => {
    const entity = Object.assign(new ApiKeyEntity(), {
      id: 'k-1',
      workspaceId: 'ws-1',
      memberId: 'member-1',
      name: 'old',
      publicId: 'abcdefghijkl',
      secretHash: 'f'.repeat(64),
      lastChars: 'xYz',
      scopes: ['asset.read', 'asset.write'],
      expiresAt: null,
      lastUsedAt: new Date('2026-05-01T00:00:00Z'),
      disabledAt: null,
      disabledById: null,
      createdAt: NOW,
      updatedAt: NOW,
      member: { user: { id: 'user-9' } },
    });

    const apiKey = toApiKey(entity);

    expect(apiKey.ownerUserId).toBe('user-9');
    expect(apiKey.ownerMemberId).toBe('member-1');
    expect(apiKey.lastChars).toBe('xYz');
    expect(apiKey.scopes.toArray()).toEqual(['asset.write']);
    expect(apiKey.lastUsedAt).toEqual(new Date('2026-05-01T00:00:00Z'));
    expect(apiKey.expiresAt).toBeNull();
  });

  it('maps nullable columns that the driver returns as undefined to null', () => {
    const entity = Object.assign(new ApiKeyEntity(), {
      id: 'k-1',
      workspaceId: 'ws-1',
      memberId: 'member-1',
      name: 'n',
      publicId: 'abcdefghijkl',
      secretHash: 'f'.repeat(64),
      lastChars: 'abc',
      scopes: ['asset.read'],
      createdAt: NOW,
      member: { user: { id: 'user-9' } },
    });

    const snapshot = toApiKey(entity).snapshot();

    expect(snapshot.expiresAt).toBeNull();
    expect(snapshot.lastUsedAt).toBeNull();
    expect(snapshot.disabledAt).toBeNull();
    expect(snapshot.disabledByUserId).toBeNull();
  });
});
