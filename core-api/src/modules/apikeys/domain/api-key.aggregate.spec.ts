import {
  ConflictError,
  InvalidInputError,
} from '../../../common/errors/domain.errors';
import {
  API_KEY_LAST_USED_THROTTLE_MS,
  API_KEY_MAX_TTL_DAYS,
} from '../../../common/constants/app.constants';
import { ApiKey, type IssueApiKeyInput } from './api-key.aggregate';
import { ApiKeyToken } from './api-key-token';

const CATALOG = [
  'asset.read',
  'asset.write',
  'target.read',
  'target.write',
  'job.read',
  'apikey.write',
];
const OWNER_KEYS = ['asset.write', 'target.read', 'apikey.write'];
const NOW = new Date('2026-12-16T10:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const input = (
  overrides: Partial<IssueApiKeyInput> = {},
): IssueApiKeyInput => ({
  workspaceId: 'ws-1',
  ownerMemberId: 'member-1',
  ownerUserId: 'user-1',
  name: 'CI scanner',
  scopes: ['asset.read', 'target.read'],
  ...overrides,
});

const issue = (overrides: Partial<IssueApiKeyInput> = {}, now = NOW) =>
  ApiKey.issue(input(overrides), OWNER_KEYS, CATALOG, now);

describe('ApiKey', () => {
  describe('issue', () => {
    it('returns the aggregate and the plaintext token once', () => {
      const { apiKey, token } = issue();

      expect(token).toMatch(/^oasm_[0-9A-Za-z]{12}_[0-9A-Za-z]{43}$/);
      expect(apiKey.publicId).toBe(token.slice(5, 17));
      expect(apiKey.secretHash).toBe(ApiKeyToken.parse(token)?.hash());
      expect(apiKey.lastChars).toBe(token.slice(-3));
      expect(apiKey.workspaceId).toBe('ws-1');
      expect(apiKey.ownerMemberId).toBe('member-1');
      expect(apiKey.ownerUserId).toBe('user-1');
      expect(apiKey.createdAt).toEqual(NOW);
      expect(apiKey.lastUsedAt).toBeNull();
      expect(apiKey.disabledAt).toBeNull();
      expect(apiKey.disabledByUserId).toBeNull();
      expect(apiKey.id).toEqual(expect.any(String));
    });

    it('never stores the token in the aggregate', () => {
      const { apiKey, token } = issue();

      expect(JSON.stringify(apiKey.snapshot())).not.toContain(token);
      expect(JSON.stringify(apiKey.snapshot())).not.toContain(token.slice(18));
    });

    it('issues a different token each time', () => {
      expect(issue().token).not.toBe(issue().token);
    });

    it('trims the name', () => {
      expect(issue({ name: '  CI scanner  ' }).apiKey.name).toBe('CI scanner');
    });

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['over 100 chars', 'x'.repeat(101)],
    ])('rejects a name that is %s', (_label, name) => {
      expect(() => issue({ name })).toThrow(
        new InvalidInputError('API key name must be 1 to 100 characters'),
      );
    });

    it('accepts a name of exactly 100 chars', () => {
      expect(issue({ name: 'x'.repeat(100) }).apiKey.name).toHaveLength(100);
    });

    it('normalises explicit scopes', () => {
      const { apiKey } = issue({
        scopes: ['target.read', 'asset.write', 'asset.read'],
      });

      expect(apiKey.scopes.toArray()).toEqual(['asset.write', 'target.read']);
    });

    it('expands a preset against the owner permissions', () => {
      const { apiKey } = issue({ preset: 'read', scopes: undefined });

      expect(apiKey.scopes.toArray()).toEqual(['asset.read', 'target.read']);
    });

    it('requires exactly one of preset or scopes', () => {
      const message = 'Provide either a preset or scopes, not both';
      expect(() => issue({ scopes: undefined })).toThrow(
        new InvalidInputError(message),
      );
      expect(() => issue({ preset: 'read' })).toThrow(
        new InvalidInputError(message),
      );
    });

    it('blocks scopes beyond the owner permissions', () => {
      expect(() => issue({ scopes: ['asset.write', 'target.write'] })).toThrow(
        new InvalidInputError(
          'API key scopes exceed your permissions. Missing: target.write',
        ),
      );
    });

    it('blocks a forbidden scope the owner holds', () => {
      expect(() => issue({ scopes: ['apikey.write'] })).toThrow(
        InvalidInputError,
      );
    });

    it('blocks a scope outside the catalog', () => {
      expect(() => issue({ scopes: ['ghost.read'] })).toThrow(
        InvalidInputError,
      );
    });

    describe('expiry', () => {
      it('never expires when expiresAt is omitted or null', () => {
        expect(issue().apiKey.expiresAt).toBeNull();
        expect(issue({ expiresAt: null }).apiKey.expiresAt).toBeNull();
      });

      it('accepts a date in the future up to the maximum TTL', () => {
        const soon = new Date(NOW.getTime() + 1);
        const max = new Date(NOW.getTime() + API_KEY_MAX_TTL_DAYS * DAY);

        expect(issue({ expiresAt: soon }).apiKey.expiresAt).toEqual(soon);
        expect(issue({ expiresAt: max }).apiKey.expiresAt).toEqual(max);
      });

      it('rejects now and the past', () => {
        const message = 'Expiry must be in the future';
        expect(() => issue({ expiresAt: NOW })).toThrow(
          new InvalidInputError(message),
        );
        expect(() =>
          issue({ expiresAt: new Date(NOW.getTime() - DAY) }),
        ).toThrow(new InvalidInputError(message));
      });

      it('rejects beyond the maximum TTL', () => {
        const tooFar = new Date(NOW.getTime() + API_KEY_MAX_TTL_DAYS * DAY + 1);

        expect(() => issue({ expiresAt: tooFar })).toThrow(
          new InvalidInputError('Expiry must be within 365 days'),
        );
      });

      it('rejects an invalid date', () => {
        expect(() => issue({ expiresAt: new Date('nope') })).toThrow(
          new InvalidInputError('Expiry must be in the future'),
        );
      });
    });
  });

  describe('isActive / status', () => {
    it('is active until disabled when it has no expiry', () => {
      const { apiKey } = issue();

      expect(apiKey.isActive(NOW)).toBe(true);
      expect(apiKey.isActive(new Date(NOW.getTime() + 5000 * DAY))).toBe(true);
      expect(apiKey.status(NOW)).toBe('active');
    });

    it('expires exactly at expiresAt', () => {
      const expiresAt = new Date(NOW.getTime() + DAY);
      const { apiKey } = issue({ expiresAt });

      expect(apiKey.isActive(new Date(expiresAt.getTime() - 1))).toBe(true);
      expect(apiKey.isActive(expiresAt)).toBe(false);
      expect(apiKey.status(expiresAt)).toBe('expired');
    });

    it('is inactive once disabled, even before its expiry', () => {
      const { apiKey } = issue({ expiresAt: new Date(NOW.getTime() + DAY) });

      apiKey.disable('user-9', NOW);

      expect(apiKey.isActive(NOW)).toBe(false);
      expect(apiKey.status(NOW)).toBe('disabled');
    });

    it('is expired, not disabled, once past its expiry: expired wins over everything', () => {
      const expiresAt = new Date(NOW.getTime() + DAY);
      const { apiKey } = issue({ expiresAt });
      apiKey.disable('user-9', NOW);

      expect(apiKey.status(new Date(expiresAt.getTime() - 1))).toBe('disabled');
      expect(apiKey.status(expiresAt)).toBe('expired');
      expect(apiKey.isActive(expiresAt)).toBe(false);
    });

    it('is active again once enabled', () => {
      const { apiKey } = issue();
      apiKey.disable('user-9', NOW);

      apiKey.enable(NOW);

      expect(apiKey.status(NOW)).toBe('active');
      expect(apiKey.isActive(NOW)).toBe(true);
    });
  });

  describe('disable', () => {
    it('records who and when and reports the change', () => {
      const { apiKey } = issue();

      expect(apiKey.disable('user-9', NOW)).toBe(true);

      expect(apiKey.disabledAt).toEqual(NOW);
      expect(apiKey.disabledByUserId).toBe('user-9');
    });

    it('is idempotent: a second disable changes nothing and does not throw', () => {
      const { apiKey } = issue();
      apiKey.disable('user-9', NOW);

      let changed = true;
      expect(() => {
        changed = apiKey.disable('user-2', new Date(NOW.getTime() + 1000));
      }).not.toThrow();

      expect(changed).toBe(false);
      expect(apiKey.disabledAt).toEqual(NOW);
      expect(apiKey.disabledByUserId).toBe('user-9');
    });

    it('can be done again and again with enable in between', () => {
      const { apiKey } = issue();
      const later = new Date(NOW.getTime() + 1000);

      apiKey.disable('user-9', NOW);
      apiKey.enable(NOW);
      expect(apiKey.disable('user-2', later)).toBe(true);

      expect(apiKey.disabledAt).toEqual(later);
      expect(apiKey.disabledByUserId).toBe('user-2');
    });
  });

  describe('enable', () => {
    it('clears who and when and reports the change', () => {
      const { apiKey } = issue();
      apiKey.disable('user-9', NOW);

      expect(apiKey.enable(NOW)).toBe(true);

      expect(apiKey.disabledAt).toBeNull();
      expect(apiKey.disabledByUserId).toBeNull();
    });

    it('is idempotent: enabling an enabled key changes nothing and does not throw', () => {
      const { apiKey } = issue();

      expect(apiKey.enable(NOW)).toBe(false);
      expect(apiKey.status(NOW)).toBe('active');
    });

    it('refuses an expired key, disabled or not', () => {
      const expiresAt = new Date(NOW.getTime() + DAY);
      const { apiKey } = issue({ expiresAt });
      const later = new Date(expiresAt.getTime() + 1);
      const message = new ConflictError('An expired API key cannot be enabled');

      expect(() => apiKey.enable(later)).toThrow(message);
      apiKey.disable('user-9', NOW);
      expect(() => apiKey.enable(later)).toThrow(message);
      expect(apiKey.disabledAt).toEqual(NOW);
    });

    it('refuses a key that expires exactly now', () => {
      const expiresAt = new Date(NOW.getTime() + DAY);
      const { apiKey } = issue({ expiresAt });
      apiKey.disable('user-9', NOW);

      expect(() => apiKey.enable(expiresAt)).toThrow(ConflictError);
    });
  });

  describe('rename', () => {
    it('trims and replaces the name', () => {
      const { apiKey } = issue();

      apiKey.rename('  Renamed ');

      expect(apiKey.name).toBe('Renamed');
    });

    it('applies the same name rule as issue and keeps the old name on failure', () => {
      const { apiKey } = issue();

      expect(() => apiKey.rename('   ')).toThrow(InvalidInputError);
      expect(apiKey.name).toBe('CI scanner');
    });

    it.each(['disabled', 'expired'])('renames a %s key too', (state) => {
      const expiresAt = new Date(NOW.getTime() + DAY);
      const { apiKey } = issue({ expiresAt });
      if (state === 'disabled') apiKey.disable('admin-1', NOW);
      const now = state === 'expired' ? new Date(expiresAt.getTime() + 1) : NOW;

      apiKey.rename('Renamed');

      expect(apiKey.name).toBe('Renamed');
      expect(apiKey.status(now)).toBe(state);
    });
  });

  describe('updateScopes', () => {
    it('replaces the scopes with an explicit list, normalised', () => {
      const { apiKey } = issue();

      const change = apiKey.updateScopes(
        { scopes: ['target.read', 'asset.write', 'asset.read'] },
        OWNER_KEYS,
        CATALOG,
      );

      expect(apiKey.scopes.toArray()).toEqual(['asset.write', 'target.read']);
      expect(change).toEqual({ added: ['asset.write'], removed: ['asset.read'] });
    });

    it('expands a preset against the owner permissions now, like issue', () => {
      const { apiKey } = issue({ scopes: ['asset.read'] });

      const change = apiKey.updateScopes({ preset: 'read' }, OWNER_KEYS, CATALOG);

      expect(apiKey.scopes.toArray()).toEqual(['asset.read', 'target.read']);
      expect(change).toEqual({ added: ['target.read'], removed: [] });
    });

    it('reports no change for the same scopes', () => {
      const { apiKey } = issue();

      expect(
        apiKey.updateScopes({ scopes: ['target.read', 'asset.read'] }, OWNER_KEYS, CATALOG),
      ).toEqual({ added: [], removed: [] });
    });

    it('requires exactly one of preset or scopes', () => {
      const { apiKey } = issue();
      const message = 'Provide either a preset or scopes, not both';

      expect(() => apiKey.updateScopes({}, OWNER_KEYS, CATALOG)).toThrow(
        new InvalidInputError(message),
      );
      expect(() =>
        apiKey.updateScopes({ preset: 'read', scopes: ['asset.read'] }, OWNER_KEYS, CATALOG),
      ).toThrow(new InvalidInputError(message));
    });

    it.each([
      ['empty', [], 'At least one scope is required'],
      ['forbidden', ['apikey.write'], 'API key scope not allowed: apikey.write'],
      ['the wildcard', ['*'], 'API key scope not allowed: *'],
      ['outside the catalog', ['ghost.read'], 'Unknown API key scope: ghost.read'],
      [
        'beyond the owner permissions',
        ['asset.write', 'target.write'],
        'API key scopes exceed your permissions. Missing: target.write',
      ],
    ])('rejects scopes that are %s and keeps the old ones', (_label, scopes, message) => {
      const { apiKey } = issue();

      expect(() => apiKey.updateScopes({ scopes }, OWNER_KEYS, CATALOG)).toThrow(
        new InvalidInputError(message),
      );
      expect(apiKey.scopes.toArray()).toEqual(['asset.read', 'target.read']);
    });

    it('rejects a preset the owner cannot fill, like issue', () => {
      const { apiKey } = issue();

      expect(() => apiKey.updateScopes({ preset: 'read' }, [], CATALOG)).toThrow(
        InvalidInputError,
      );
    });

    it.each(['disabled', 'expired'])('updates the scopes of a %s key too', (state) => {
      const { apiKey } = issue({ expiresAt: new Date(NOW.getTime() + DAY) });
      if (state === 'disabled') apiKey.disable('admin-1', NOW);

      apiKey.updateScopes({ scopes: ['asset.write'] }, OWNER_KEYS, CATALOG);

      expect(apiKey.scopes.toArray()).toEqual(['asset.write']);
    });
  });

  describe('effectivePermissions', () => {
    it('is the scopes limited to what the owner holds now', () => {
      const { apiKey } = issue({ scopes: ['asset.write', 'target.read'] });

      expect(
        apiKey.effectivePermissions(['asset.write', 'target.read']),
      ).toEqual(['asset.write', 'target.read']);
      expect(
        apiKey.effectivePermissions(['asset.read', 'target.read']),
      ).toEqual(['asset.read', 'target.read']);
      expect(apiKey.effectivePermissions(['target.read'])).toEqual([
        'target.read',
      ]);
      expect(apiKey.effectivePermissions([])).toEqual([]);
    });

    it('never exceeds the granted scopes even for a wildcard owner', () => {
      const { apiKey } = issue({ scopes: ['asset.read'] });

      expect(apiKey.effectivePermissions(['*'])).toEqual(['asset.read']);
    });
  });

  describe('shouldTouch', () => {
    it('is true when the key was never used', () => {
      expect(issue().apiKey.shouldTouch(NOW)).toBe(true);
    });

    it('is false inside the throttle window and true at its edge', () => {
      const { apiKey } = issue();
      const restored = ApiKey.restore({
        ...apiKey.snapshot(),
        lastUsedAt: NOW,
      });

      expect(
        restored.shouldTouch(
          new Date(NOW.getTime() + API_KEY_LAST_USED_THROTTLE_MS - 1),
        ),
      ).toBe(false);
      expect(
        restored.shouldTouch(
          new Date(NOW.getTime() + API_KEY_LAST_USED_THROTTLE_MS),
        ),
      ).toBe(true);
    });
  });

  describe('restore / snapshot', () => {
    it('rebuilds an equal aggregate without validating the catalog again', () => {
      const { apiKey } = issue({ scopes: ['asset.write', 'target.read'] });
      const props = {
        ...apiKey.snapshot(),
        scopes: ['retired.read', 'asset.write'],
      };

      const restored = ApiKey.restore(props);

      expect(restored.scopes.toArray()).toEqual([
        'asset.write',
        'retired.read',
      ]);
      expect(restored.snapshot().publicId).toBe(apiKey.publicId);
      expect(restored.id).toBe(apiKey.id);
    });

    it('keeps lastChars through snapshot and restore', () => {
      const { apiKey, token } = issue();

      const restored = ApiKey.restore(apiKey.snapshot());

      expect(apiKey.snapshot().lastChars).toBe(token.slice(-3));
      expect(restored.lastChars).toBe(token.slice(-3));
      expect(restored.snapshot()).toEqual(apiKey.snapshot());
    });

    it.each([
      ['empty', ''],
      ['2 characters', 'ab'],
      ['4 characters', 'abcd'],
      ['a symbol', 'a-c'],
    ])('refuses to restore lastChars that is %s', (_label, lastChars) => {
      const { apiKey } = issue();

      expect(() => ApiKey.restore({ ...apiKey.snapshot(), lastChars })).toThrow(
        'lastChars must be exactly 3 base62 characters',
      );
    });

    it('keeps lastChars when renamed, disabled and enabled', () => {
      const { apiKey, token } = issue();

      apiKey.rename('renamed');
      apiKey.disable('admin-1', NOW);
      apiKey.enable(NOW);

      expect(apiKey.lastChars).toBe(token.slice(-3));
    });

    it('snapshot returns plain scopes array', () => {
      const { apiKey } = issue();

      expect(apiKey.snapshot().scopes).toEqual(['asset.read', 'target.read']);
    });
  });
});
