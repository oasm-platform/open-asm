import { InvalidInputError } from '../../../common/errors/domain.errors';
import { ApiKeyScopes } from './api-key-scopes';

const CATALOG = [
  'asset.read',
  'asset.write',
  'target.read',
  'target.write',
  'vulnerability.read',
  'vulnerability.write',
  'job.read',
  'workspace.delete',
  'member.write',
  'apikey.write',
  'apikey.manage',
  'invitation.write',
  'workspace.config',
  'integration.read',
  'integration.write',
  'proxy.read',
  'proxy.write',
  'worker.read',
  'worker.write',
  'agent.read',
  'agent.write',
  'artifact.manage',
  'job.delete',
  'audit.read',
];

describe('ApiKeyScopes', () => {
  describe('of', () => {
    it('dedupes, sorts and drops x.read when x.write is present', () => {
      const scopes = ApiKeyScopes.of(
        ['target.read', 'asset.write', 'asset.read', 'asset.write', 'job.read'],
        CATALOG,
      );

      expect(scopes.toArray()).toEqual([
        'asset.write',
        'job.read',
        'target.read',
      ]);
    });

    it('keeps x.read alone when there is no x.write', () => {
      expect(ApiKeyScopes.of(['asset.read'], CATALOG).toArray()).toEqual([
        'asset.read',
      ]);
    });

    it('rejects an empty set', () => {
      expect(() => ApiKeyScopes.of([], CATALOG)).toThrow(
        new InvalidInputError('At least one scope is required'),
      );
    });

    it('rejects a key outside the catalog', () => {
      expect(() =>
        ApiKeyScopes.of(['asset.read', 'nope.read'], CATALOG),
      ).toThrow(new InvalidInputError('Unknown API key scope: nope.read'));
    });

    it('rejects the wildcard', () => {
      expect(() => ApiKeyScopes.of(['*'], [...CATALOG, '*'])).toThrow(
        new InvalidInputError('API key scope not allowed: *'),
      );
    });

    it.each([
      'apikey.write',
      'apikey.manage',
      'member.write',
      'invitation.write',
      'workspace.delete',
      'workspace.config',
      'integration.read',
      'integration.write',
      'proxy.read',
      'proxy.write',
      'worker.read',
      'worker.write',
      'agent.write',
      'artifact.manage',
      'job.delete',
      'audit.read',
    ])('rejects the forbidden scope %s', (key) => {
      expect(() => ApiKeyScopes.of(['asset.read', key], CATALOG)).toThrow(
        new InvalidInputError(`API key scope not allowed: ${key}`),
      );
    });

    it('does not share state with the input array', () => {
      const input = ['asset.read'];
      const scopes = ApiKeyScopes.of(input, CATALOG);

      input.push('job.read');

      expect(scopes.toArray()).toEqual(['asset.read']);
    });
  });

  describe('restore', () => {
    it('normalises without consulting the catalog', () => {
      expect(
        ApiKeyScopes.restore([
          'old.thing',
          'asset.read',
          'asset.write',
        ]).toArray(),
      ).toEqual(['asset.write', 'old.thing']);
    });

    it('drops a scope that became forbidden after the key was issued', () => {
      const scopes = ApiKeyScopes.restore([
        'asset.read',
        'integration.write',
        'worker.read',
        'audit.read',
        'job.delete',
        '*',
      ]);

      expect(scopes.toArray()).toEqual(['asset.read']);
    });

    it('keeps the grantable sibling of a dropped scope', () => {
      expect(
        ApiKeyScopes.restore(['agent.read', 'agent.write']).toArray(),
      ).toEqual(['agent.read']);
    });
  });

  describe('fromPreset', () => {
    const owner = [
      'asset.write',
      'target.read',
      'vulnerability.write',
      'apikey.write',
    ];

    it('read grants a .read for everything the owner holds, write included', () => {
      const scopes = ApiKeyScopes.fromPreset('read', owner, CATALOG);

      expect(scopes.toArray()).toEqual([
        'asset.read',
        'target.read',
        'vulnerability.read',
      ]);
    });

    it('write grants every catalog key the owner holds except forbidden ones', () => {
      const scopes = ApiKeyScopes.fromPreset('write', owner, CATALOG);

      expect(scopes.toArray()).toEqual([
        'asset.write',
        'target.read',
        'vulnerability.write',
      ]);
    });

    it('for a wildcard owner grants the whole catalog minus forbidden keys', () => {
      const scopes = ApiKeyScopes.fromPreset('write', ['*'], CATALOG);

      expect(scopes.toArray()).toEqual([
        'agent.read',
        'asset.write',
        'job.read',
        'target.write',
        'vulnerability.write',
      ]);
    });

    it('write leaves out workspace.write (too broad) but keeps workspace.read', () => {
      const catalog = ['workspace.read', 'workspace.write', 'asset.write'];

      const scopes = ApiKeyScopes.fromPreset('write', ['*'], catalog);

      expect(scopes.toArray()).toEqual(['asset.write', 'workspace.read']);
    });

    it('still lets workspace.write be chosen explicitly in custom scopes', () => {
      const scopes = ApiKeyScopes.of(
        ['workspace.write'],
        ['workspace.read', 'workspace.write'],
      );

      expect(scopes.toArray()).toEqual(['workspace.write']);
    });

    it('read preset for a wildcard owner only has .read keys', () => {
      const scopes = ApiKeyScopes.fromPreset('read', ['*'], CATALOG);

      expect(scopes.toArray()).toEqual([
        'agent.read',
        'asset.read',
        'job.read',
        'target.read',
        'vulnerability.read',
      ]);
    });

    it('never grants a forbidden scope through a preset, whatever the owner holds', () => {
      const forbidden = [
        'workspace.config',
        'integration.read',
        'integration.write',
        'proxy.read',
        'proxy.write',
        'worker.read',
        'worker.write',
        'agent.write',
        'artifact.manage',
        'job.delete',
        'audit.read',
      ];

      for (const preset of ['read', 'write'] as const) {
        const keys = ApiKeyScopes.fromPreset(preset, ['*'], CATALOG).toArray();
        expect(keys.filter((key) => forbidden.includes(key))).toEqual([]);
      }
    });

    it('never includes the wildcard even when the catalog lists it', () => {
      const scopes = ApiKeyScopes.fromPreset('write', ['*'], [...CATALOG, '*']);

      expect(scopes.toArray()).not.toContain('*');
    });

    it('rejects when the owner holds nothing grantable', () => {
      expect(() => ApiKeyScopes.fromPreset('write', [], CATALOG)).toThrow(
        new InvalidInputError('At least one scope is required'),
      );
      expect(() =>
        ApiKeyScopes.fromPreset('write', ['apikey.write'], CATALOG),
      ).toThrow(InvalidInputError);
    });

    it('rejects an unknown preset', () => {
      expect(() =>
        ApiKeyScopes.fromPreset('admin' as 'read', ['*'], CATALOG),
      ).toThrow(new InvalidInputError('Unknown API key preset: admin'));
    });
  });

  describe('assertGrantableBy', () => {
    it('passes when the owner holds every scope', () => {
      const scopes = ApiKeyScopes.of(['asset.read', 'target.write'], CATALOG);

      expect(() =>
        scopes.assertGrantableBy(['asset.write', 'target.write']),
      ).not.toThrow();
    });

    it('passes for a wildcard owner', () => {
      const scopes = ApiKeyScopes.of(['asset.write', 'job.read'], CATALOG);

      expect(() => scopes.assertGrantableBy(['*'])).not.toThrow();
    });

    it('lists every missing key', () => {
      const scopes = ApiKeyScopes.of(
        ['asset.write', 'target.write', 'job.read'],
        CATALOG,
      );

      expect(() =>
        scopes.assertGrantableBy(['asset.read', 'job.read']),
      ).toThrow(
        new InvalidInputError(
          'API key scopes exceed your permissions. Missing: asset.write, target.write',
        ),
      );
    });

    it('does not let read satisfy write', () => {
      const scopes = ApiKeyScopes.of(['asset.write'], CATALOG);

      expect(() => scopes.assertGrantableBy(['asset.read'])).toThrow(
        InvalidInputError,
      );
    });
  });

  describe('classify', () => {
    const preset = ['asset.write', 'target.read'];

    it('is read when every scope is a .read, however many', () => {
      expect(
        ApiKeyScopes.classify(['asset.read', 'target.read', 'job.read'], preset),
      ).toBe('read');
      expect(ApiKeyScopes.classify(['asset.read'], preset)).toBe('read');
    });

    it('is all when the scopes equal what the write preset gives now', () => {
      expect(ApiKeyScopes.classify(['asset.write', 'target.read'], preset)).toBe('all');
    });

    it('is all when the scopes go beyond the write preset', () => {
      expect(
        ApiKeyScopes.classify(
          ['asset.write', 'target.read', 'workspace.write', 'job.read'],
          preset,
        ),
      ).toBe('all');
    });

    it('is custom when one scope of the write preset is missing', () => {
      expect(ApiKeyScopes.classify(['asset.write'], preset)).toBe('custom');
    });

    it('is custom with a write scope that does not cover the preset', () => {
      expect(
        ApiKeyScopes.classify(['target.write', 'job.read'], preset),
      ).toBe('custom');
    });

    it('is custom for no scopes at all', () => {
      expect(ApiKeyScopes.classify([], preset)).toBe('custom');
      expect(ApiKeyScopes.classify([], [])).toBe('custom');
    });

    it('is never all when the write preset is empty (the owner holds nothing grantable)', () => {
      expect(ApiKeyScopes.classify(['asset.write'], [])).toBe('custom');
      expect(ApiKeyScopes.classify(['asset.read'], [])).toBe('read');
    });

    it('does not depend on the order of the scopes', () => {
      expect(
        ApiKeyScopes.classify(['target.read', 'asset.write'], [...preset].reverse()),
      ).toBe('all');
      expect(ApiKeyScopes.classify(['target.read', 'asset.read'], preset)).toBe('read');
    });
  });

  describe('writePresetFor', () => {
    it('is what the write preset grants the owner now', () => {
      expect(
        ApiKeyScopes.writePresetFor(
          ['asset.write', 'target.read', 'apikey.write'],
          CATALOG,
        ),
      ).toEqual(['asset.write', 'target.read']);
    });

    it('is empty, not an error, when the owner holds nothing grantable', () => {
      expect(ApiKeyScopes.writePresetFor(['apikey.write'], CATALOG)).toEqual([]);
      expect(ApiKeyScopes.writePresetFor([], CATALOG)).toEqual([]);
    });
  });

  describe('presetFor', () => {
    const owner = ['asset.write', 'target.read', 'apikey.write'];

    it('expands the read preset like fromPreset', () => {
      expect(ApiKeyScopes.presetFor('read', owner, CATALOG)).toEqual(
        ApiKeyScopes.fromPreset('read', owner, CATALOG).toArray(),
      );
      expect(ApiKeyScopes.presetFor('read', owner, CATALOG)).toEqual([
        'asset.read',
        'target.read',
      ]);
    });

    it('expands the write preset like fromPreset', () => {
      expect(ApiKeyScopes.presetFor('write', owner, CATALOG)).toEqual([
        'asset.write',
        'target.read',
      ]);
    });

    it('is empty, not an error, when the owner holds nothing grantable', () => {
      expect(ApiKeyScopes.presetFor('read', [], CATALOG)).toEqual([]);
      expect(ApiKeyScopes.presetFor('write', ['apikey.write'], CATALOG)).toEqual(
        [],
      );
    });

    it('treats a refused preset (unknown name) like an empty one', () => {
      expect(ApiKeyScopes.presetFor('admin' as 'read', owner, CATALOG)).toEqual(
        [],
      );
    });

    it('rethrows any failure that is not a refusal of the domain', () => {
      expect(() =>
        ApiKeyScopes.presetFor('read', owner, null as unknown as string[]),
      ).toThrow(TypeError);
    });
  });

  describe('grantableFor', () => {
    it('is the catalog limited to what the owner holds and a key may carry', () => {
      expect(
        ApiKeyScopes.grantableFor(
          ['asset.write', 'target.read', 'apikey.write'],
          CATALOG,
        ),
      ).toEqual(['asset.read', 'asset.write', 'target.read']);
    });

    it('never offers a forbidden scope, even to a wildcard owner', () => {
      const keys = ApiKeyScopes.grantableFor(['*'], [...CATALOG, '*']);

      expect(keys).toContain('asset.write');
      expect(keys).not.toContain('*');
      expect(keys).not.toContain('apikey.write');
      expect(keys).not.toContain('workspace.delete');
    });

    it('keeps the catalog order and is empty for an owner holding nothing', () => {
      expect(ApiKeyScopes.grantableFor([], CATALOG)).toEqual([]);
      expect(ApiKeyScopes.grantableFor(['*'], ['target.read', 'asset.read'])).toEqual(
        ['target.read', 'asset.read'],
      );
    });
  });
});
