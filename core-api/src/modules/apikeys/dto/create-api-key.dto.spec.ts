import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateApiKeyDto } from './create-api-key.dto';
import { ListWorkspaceApiKeysQueryDto } from './list-workspace-api-keys-query.dto';

const errorsOf = async <T extends object>(cls: new () => T, plain: object) =>
  (await validate(plainToInstance(cls, plain))).map((e) => e.property).sort();

describe('CreateApiKeyDto', () => {
  it('accepts a name with a preset and no expiry', async () => {
    expect(await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'read' })).toEqual([]);
    expect(await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'write' })).toEqual([]);
  });

  it('accepts a name with explicit scopes and an ISO expiry', async () => {
    expect(
      await errorsOf(CreateApiKeyDto, {
        name: 'CI',
        scopes: ['asset.read', 'target.write'],
        expiresAt: '2027-01-01T00:00:00Z',
      }),
    ).toEqual([]);
  });

  it('needs a name', async () => {
    expect(await errorsOf(CreateApiKeyDto, { preset: 'read' })).toContain('name');
    expect(await errorsOf(CreateApiKeyDto, { name: '', preset: 'read' })).toContain('name');
  });

  it('refuses a name over 100 characters or with control characters', async () => {
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'x'.repeat(101), preset: 'read' }),
    ).toContain('name');
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'bad\u0000name', preset: 'read' }),
    ).toContain('name');
  });

  it('needs a preset or scopes', async () => {
    const errors = await errorsOf(CreateApiKeyDto, { name: 'CI' });

    expect(errors).toEqual(expect.arrayContaining(['preset']));
  });

  it('rejects an unknown preset', async () => {
    expect(await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'admin' })).toContain('preset');
  });

  it.each([
    ['uppercase', ['Asset.read']],
    ['no dot', ['assetread']],
    ['wildcard', ['*']],
    ['extra segment', ['asset.read.more']],
    ['not a string', [1]],
  ])('rejects a scope that is %s', async (_label, scopes) => {
    expect(await errorsOf(CreateApiKeyDto, { name: 'CI', scopes })).toContain('scopes');
  });

  it('rejects duplicate scopes and more than 100 of them', async () => {
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'CI', scopes: ['asset.read', 'asset.read'] }),
    ).toContain('scopes');
    expect(
      await errorsOf(CreateApiKeyDto, {
        name: 'CI',
        scopes: Array.from({ length: 101 }, (_, i) => `res${String.fromCharCode(97 + (i % 26))}${'a'.repeat(Math.floor(i / 26))}.read`),
      }),
    ).toContain('scopes');
  });

  it.each([
    ['a date without a time', '2027-01-01'],
    ['a date-time without a zone', '2027-01-01T00:00:00'],
    ['a date-time with a space', '2027-01-01 00:00:00Z'],
    ['an impossible day', '2027-02-30T00:00:00Z'],
  ])('rejects an expiry that is %s, so a local-time guess never decides the lifetime', async (_label, expiresAt) => {
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'read', expiresAt }),
    ).toContain('expiresAt');
  });

  it.each(['2027-01-01T00:00:00Z', '2027-01-01T07:00:00+07:00', '2027-01-01T00:00:00.123Z'])(
    'accepts the zoned expiry %s',
    async (expiresAt) => {
      expect(
        await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'read', expiresAt }),
      ).toEqual([]);
    },
  );

  it('rejects an empty scopes list instead of issuing a key that can do nothing', async () => {
    expect(await errorsOf(CreateApiKeyDto, { name: 'CI', scopes: [] })).toContain('scopes');
  });

  it('rejects a preset together with scopes', async () => {
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'read', scopes: ['asset.read'] }),
    ).toContain('scopes');
  });

  it('trims the name before validating it', async () => {
    const dto = plainToInstance(CreateApiKeyDto, { name: '  CI  ', preset: 'read' });

    expect(dto.name).toBe('CI');
    expect(await validate(dto)).toEqual([]);
  });

  it('rejects a name of only whitespace', async () => {
    expect(await errorsOf(CreateApiKeyDto, { name: '   \t ', preset: 'read' })).toContain('name');
  });

  it('rejects an expiry that is not an ISO date', async () => {
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'read', expiresAt: 'tomorrow' }),
    ).toContain('expiresAt');
    expect(
      await errorsOf(CreateApiKeyDto, { name: 'CI', preset: 'read', expiresAt: '2026-02-30' }),
    ).toContain('expiresAt');
  });
});

describe('ListWorkspaceApiKeysQueryDto', () => {
  it('accepts no filter and a member uuid', async () => {
    expect(await errorsOf(ListWorkspaceApiKeysQueryDto, {})).toEqual([]);
    expect(
      await errorsOf(ListWorkspaceApiKeysQueryDto, {
        memberId: '3f2b8c1e-9d4a-4c6b-8a1e-2b7f5d9c0a11',
        page: '2',
      }),
    ).toEqual([]);
  });

  it('does not offer sorting: the list has one stable order', () => {
    const query = plainToInstance(ListWorkspaceApiKeysQueryDto, { page: '1' });

    expect(query).toMatchObject({ page: 1, limit: 10 });
    expect(query.search).toBeUndefined();
    expect(query.status).toBeUndefined();
    expect(query).not.toHaveProperty('sortBy');
    expect(query).not.toHaveProperty('sortOrder');
  });

  it('accepts a search term and each status', async () => {
    expect(await errorsOf(ListWorkspaceApiKeysQueryDto, { search: 'deploy' })).toEqual([]);
    for (const status of ['active', 'disabled', 'expired']) {
      expect(await errorsOf(ListWorkspaceApiKeysQueryDto, { status })).toEqual([]);
    }
  });

  it('trims the search term and treats an empty or blank one as absent', async () => {
    expect(plainToInstance(ListWorkspaceApiKeysQueryDto, { search: '  CI  ' }).search).toBe('CI');
    for (const search of ['', '   ']) {
      const query = plainToInstance(ListWorkspaceApiKeysQueryDto, { search });

      expect(query.search).toBeUndefined();
      expect(await validate(query)).toEqual([]);
    }
  });

  it('accepts a search term of 100 characters and refuses 101', async () => {
    expect(
      await errorsOf(ListWorkspaceApiKeysQueryDto, { search: 'x'.repeat(100) }),
    ).toEqual([]);
    expect(
      await errorsOf(ListWorkspaceApiKeysQueryDto, { search: 'x'.repeat(101) }),
    ).toContain('search');
  });

  it('refuses a search term with control characters or that is not a string', async () => {
    expect(
      await errorsOf(ListWorkspaceApiKeysQueryDto, { search: 'bad\u0000term' }),
    ).toContain('search');
    expect(await errorsOf(ListWorkspaceApiKeysQueryDto, { search: ['a', 'b'] })).toContain(
      'search',
    );
  });

  it('keeps LIKE wildcards in the search term as typed: escaping is the repository job', () => {
    expect(plainToInstance(ListWorkspaceApiKeysQueryDto, { search: '100%_\\' }).search).toBe(
      '100%_\\',
    );
  });

  it.each(['bogus', 'ACTIVE', 'all', '', 'revoked'])('refuses the status %p', async (status) => {
    expect(await errorsOf(ListWorkspaceApiKeysQueryDto, { status })).toContain('status');
  });

  it('rejects a memberId that is not a uuid', async () => {
    expect(await errorsOf(ListWorkspaceApiKeysQueryDto, { memberId: 'nope' })).toContain(
      'memberId',
    );
  });
});
