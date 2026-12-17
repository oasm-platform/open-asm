import {
  effectivePermissions,
  firstMissingPermission,
} from './permission-keys.util';

describe('firstMissingPermission', () => {
  it('passes when every required key is held', () => {
    expect(
      firstMissingPermission(['target.read', 'asset.read'], ['target.read']),
    ).toBeNull();
  });

  it('passes every key with the wildcard', () => {
    expect(
      firstMissingPermission(['*'], ['target.write', 'job.read']),
    ).toBeNull();
  });

  it('lets {domain}.write satisfy {domain}.read', () => {
    expect(
      firstMissingPermission(['target.write'], ['target.read']),
    ).toBeNull();
  });

  it('does not let {domain}.read satisfy {domain}.write', () => {
    expect(firstMissingPermission(['target.read'], ['target.write'])).toBe(
      'target.write',
    );
  });

  it('returns the first key that is missing', () => {
    expect(
      firstMissingPermission(
        ['asset.read'],
        ['asset.read', 'job.read', 'worker.read'],
      ),
    ).toBe('job.read');
  });

  it('passes when nothing is required', () => {
    expect(firstMissingPermission([], [])).toBeNull();
  });
});

describe('effectivePermissions', () => {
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
  ])('drops the forbidden scope %s even when the owner holds it', (scope) => {
    expect(effectivePermissions([scope, 'asset.read'], [scope, 'asset.read'])).toEqual(
      ['asset.read'],
    );
    expect(effectivePermissions(['*'], [scope])).toEqual([]);
  });

  it('does not degrade a dropped x.write into x.read', () => {
    expect(effectivePermissions(['*'], ['agent.write'])).toEqual([]);
    expect(effectivePermissions(['agent.write'], ['agent.write'])).toEqual([]);
  });

  it('keeps the grantable sibling of a forbidden scope', () => {
    expect(effectivePermissions(['*'], ['agent.read', 'agent.write'])).toEqual([
      'agent.read',
    ]);
  });

  it('keeps every scope the owner holds', () => {
    expect(
      effectivePermissions(
        ['asset.write', 'target.read', 'job.read'],
        ['asset.write', 'target.read'],
      ),
    ).toEqual(['asset.write', 'target.read']);
  });

  it('degrades x.write to x.read when the owner only keeps read', () => {
    expect(effectivePermissions(['asset.read'], ['asset.write'])).toEqual([
      'asset.read',
    ]);
  });

  it('keeps x.read when the owner holds x.write', () => {
    expect(effectivePermissions(['asset.write'], ['asset.read'])).toEqual([
      'asset.read',
    ]);
  });

  it('drops scopes the owner no longer holds', () => {
    expect(
      effectivePermissions(['target.read'], ['asset.write', 'target.read']),
    ).toEqual(['target.read']);
    expect(effectivePermissions([], ['asset.read', 'asset.write'])).toEqual([]);
  });

  it('does not degrade a non-write scope', () => {
    expect(effectivePermissions(['job.read'], ['job.delete'])).toEqual([]);
  });

  it('never returns the wildcard, even for a wildcard owner or scope', () => {
    expect(effectivePermissions(['*'], ['asset.read', '*'])).toEqual([
      'asset.read',
    ]);
    expect(effectivePermissions(['*'], ['*'])).toEqual([]);
  });

  it('gives a wildcard owner exactly the key scopes', () => {
    expect(effectivePermissions(['*'], ['asset.write', 'job.read'])).toEqual([
      'asset.write',
      'job.read',
    ]);
  });

  it('dedupes the result', () => {
    expect(
      effectivePermissions(['asset.read'], ['asset.read', 'asset.write']),
    ).toEqual(['asset.read']);
  });

  it('returns nothing for an empty scope list', () => {
    expect(effectivePermissions(['*'], [])).toEqual([]);
  });

  it('restores a degraded scope when the owner regains the permission, never beyond scopes', () => {
    const scopes = ['asset.write', 'target.read'];

    expect(effectivePermissions(['asset.read', 'target.read'], scopes)).toEqual(
      ['asset.read', 'target.read'],
    );
    expect(
      effectivePermissions(['asset.write', 'target.read', 'job.write'], scopes),
    ).toEqual(['asset.write', 'target.read']);
    expect(effectivePermissions(['*'], scopes)).toEqual(scopes);
  });
});
