import type { ApiKey } from '../domain/api-key.aggregate';
import { toApiKeyDto } from './api-key-view';

const NOW = new Date('2026-06-01T12:00:00Z');

/** Just the part of the aggregate the view reads; `stored` is returned as given, in that order. */
function keyStoring(stored: string[], effective: string[]): ApiKey {
  return {
    id: 'k-1',
    name: 'k',
    publicId: 'abcdefghijkl',
    lastChars: 'xyz',
    scopes: { toArray: () => stored },
    effectivePermissions: () => effective,
    status: () => 'active',
    expiresAt: null,
    lastUsedAt: null,
    disabledAt: null,
    createdAt: NOW,
    ownerUserId: 'user-1',
  } as unknown as ApiKey;
}

const CATALOG = ['asset.read', 'asset.write', 'target.read', 'apikey.write'];

describe('toApiKeyDto', () => {
  it('exposes the public id and the last 3 characters, never a hash or token', () => {
    const dto = toApiKeyDto(
      keyStoring(['asset.read'], ['asset.read']),
      undefined,
      ['*'],
      NOW,
      CATALOG,
    );

    expect(dto.publicId).toBe('abcdefghijkl');
    expect(dto.lastChars).toBe('xyz');
    expect(Object.keys(dto)).not.toEqual(
      expect.arrayContaining(['secretHash', 'token', 'secret']),
    );
  });

  it('is not degraded when the same scopes come back in another order', () => {
    const dto = toApiKeyDto(
      keyStoring(['target.read', 'asset.write'], ['asset.write', 'target.read']),
      undefined,
      ['*'],
      NOW,
      CATALOG,
    );

    expect(dto.effectiveScopes).toEqual(['asset.write', 'target.read']);
    expect(dto.isDegraded).toBe(false);
  });

  it('is degraded when a scope is lost, however the lists are ordered', () => {
    const dto = toApiKeyDto(
      keyStoring(['target.read', 'asset.write'], ['target.read']),
      undefined,
      ['target.read'],
      NOW,
      CATALOG,
    );

    expect(dto.isDegraded).toBe(true);
  });

  it('is degraded when a scope is replaced by another of the same count', () => {
    const dto = toApiKeyDto(
      keyStoring(['asset.write', 'target.read'], ['asset.read', 'target.read']),
      undefined,
      ['asset.read', 'target.read'],
      NOW,
      CATALOG,
    );

    expect(dto.isDegraded).toBe(true);
  });

  it('is degraded with no effective scopes once the owner is gone', () => {
    const dto = toApiKeyDto(
      keyStoring(['asset.read'], []),
      undefined,
      null,
      NOW,
      CATALOG,
    );

    expect(dto.effectiveScopes).toEqual([]);
    expect(dto.isDegraded).toBe(true);
  });

  describe('status and disabledAt', () => {
    it('carries disabledAt and the status of the aggregate, and no revokedAt', () => {
      const at = new Date('2026-05-01T00:00:00Z');
      const key = {
        ...keyStoring(['asset.read'], ['asset.read']),
        status: () => 'disabled',
        disabledAt: at,
      } as unknown as ApiKey;

      const dto = toApiKeyDto(key, undefined, ['*'], NOW, CATALOG);

      expect(dto.status).toBe('disabled');
      expect(dto.disabledAt).toEqual(at);
      expect(dto).not.toHaveProperty('revokedAt');
    });

    it('has a null disabledAt for a key that was never disabled', () => {
      const dto = toApiKeyDto(
        keyStoring(['asset.read'], ['asset.read']),
        undefined,
        ['*'],
        NOW,
        CATALOG,
      );

      expect(dto.disabledAt).toBeNull();
    });
  });

  describe('permissionType', () => {
    const typeOf = (stored: string[], ownerKeys: string[] | null) =>
      toApiKeyDto(keyStoring(stored, stored), undefined, ownerKeys, NOW, CATALOG)
        .permissionType;

    it('is read for read scopes only', () => {
      expect(typeOf(['asset.read', 'target.read'], ['*'])).toBe('read');
    });

    it('is all when the scopes cover the write preset of the owner now', () => {
      expect(
        typeOf(['asset.write', 'target.read'], ['asset.write', 'target.read', 'apikey.write']),
      ).toBe('all');
    });

    it('is custom when the owner has since gained a permission the key lacks', () => {
      expect(typeOf(['asset.write'], ['asset.write', 'target.read'])).toBe('custom');
    });

    it('is custom for a key with a single write scope', () => {
      expect(typeOf(['asset.write'], ['*'])).toBe('custom');
    });

    it('is never all once the owner is gone', () => {
      expect(typeOf(['asset.write'], null)).toBe('custom');
    });
  });
});
