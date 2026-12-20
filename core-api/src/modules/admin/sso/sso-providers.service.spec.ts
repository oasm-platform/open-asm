import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { decrypt } from '@/common/utils/encryption.util';
import {
  getSsoProvider,
  SsoProviderType,
} from '@/modules/auth/sso/sso-registry';
import { AUTH_INSTANCE_KEY } from '@/common/constants/app.constants';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import { SsoProvider } from './entities/sso-provider.entity';
import { SsoProvidersService } from './sso-providers.service';

describe('SsoProvidersService', () => {
  let service: SsoProvidersService;
  let rows: SsoProvider[];
  let accountProviderIds: string[];
  let tick = 0;

  const repository = {
    find: jest.fn((options?: { where?: { enabled?: boolean } }) =>
      Promise.resolve(
        options?.where?.enabled ? rows.filter((r) => r.enabled) : rows,
      ),
    ),
    findOne: jest.fn(({ where: { id } }: { where: { id: string } }) =>
      Promise.resolve(rows.find((r) => r.id === id) ?? null),
    ),
    exists: jest.fn(
      ({ where: { providerId } }: { where: { providerId: string } }) =>
        Promise.resolve(rows.some((r) => r.providerId === providerId)),
    ),
    create: jest.fn((data: Partial<SsoProvider>) => data as SsoProvider),
    save: jest.fn((row: SsoProvider) => {
      row.updatedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick));
      if (!row.id) {
        row.id = `id-${rows.length + 1}`;
        row.createdAt = new Date();
        rows.push(row);
      }
      return Promise.resolve(row);
    }),
    manager: {
      // Accounts signed in with a provider (assertSameIdentitySource)
      exists: jest.fn(
        (_entity: unknown, { where: { providerId } }: { where: { providerId: string } }) =>
          Promise.resolve(accountProviderIds.includes(providerId)),
      ),
      // Users with an account at a provider (revokeSessions)
      createQueryBuilder: jest.fn(() => {
        let providerId = '';
        const builder = {
          select: () => builder,
          where: (_sql: string, params: { providerId: string }) => {
            providerId = params.providerId;
            return builder;
          },
          getRawMany: () =>
            Promise.resolve(
              accountProviderIds.includes(providerId)
                ? [{ userId: `user-of-${providerId}` }]
                : [],
            ),
        };
        return builder;
      }),
    },
    createQueryBuilder: jest.fn(() => {
      const builder = {
        select: () => builder,
        addSelect: () => builder,
        getRawOne: () =>
          Promise.resolve({
            count: String(rows.length),
            updatedAt: rows.reduce<Date | null>(
              (max, r) => (!max || (r.updatedAt && r.updatedAt > max) ? r.updatedAt ?? max : max),
              null,
            ),
          }),
      };
      return builder;
    }),
    delete: jest.fn(({ id }: { id: string }) => {
      rows = rows.filter((r) => r.id !== id);
      return Promise.resolve({ affected: 1 });
    }),
  };

  const internalAdapter = { deleteUserSessions: jest.fn(() => Promise.resolve()) };
  const auth = { $context: Promise.resolve({ internalAdapter }) };

  const entra = {
    providerId: 'entra',
    name: 'Microsoft',
    type: SsoProviderType.ENTRA,
    tenantId: 'contoso.onmicrosoft.com',
    clientId: 'client',
    clientSecret: 'secret',
  };


  beforeEach(async () => {
    rows = [];
    accountProviderIds = [];
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        SsoProvidersService,
        { provide: getRepositoryToken(SsoProvider), useValue: repository },
        { provide: AUTH_INSTANCE_KEY, useValue: auth },
      ],
    }).compile();
    service = module.get(SsoProvidersService);
  });

  afterEach(async () => {
    rows = [];
    await service.reload();
  });

  it('stores the secret encrypted, never returns it and loads the provider', async () => {
    const created = await service.create({ ...entra, roleSync: true });

    expect(created).not.toHaveProperty('clientSecret');
    expect(created.hasClientSecret).toBe(true);
    expect(created.callbackPath).toBe('/api/auth/oauth2/callback/entra');
    expect(rows[0].clientSecret).not.toBe('secret');
    expect(decrypt(rows[0].clientSecret)).toBe('secret');
    expect(rows[0].scopes).toEqual(['openid', 'profile', 'email']);
    expect(getSsoProvider('entra')).toMatchObject({
      clientSecret: 'secret',
      roleSync: true,
    });
  });

  it('stores and loads the allowed role values', async () => {
    await service.create({
      ...entra,
      allowedRoleValues: ['OASM.User', ' OASM.User '],
    });
    expect(rows[0].allowedRoleValues).toEqual(['OASM.User']);
    expect(getSsoProvider('entra')?.allowedRoleValues).toEqual(['OASM.User']);
  });

  it('refuses a taken or reserved provider id', async () => {
    await service.create(entra);
    await expect(service.create(entra)).rejects.toBeInstanceOf(ConflictError);
    await expect(
      service.create({ ...entra, providerId: 'credential' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('requires a single tenant for Entra and an issuer for the others', async () => {
    await expect(
      service.create({ ...entra, tenantId: undefined }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      service.create({ ...entra, tenantId: 'Organizations' }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      service.create({ ...entra, type: SsoProviderType.OIDC }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('always requests openid and drops duplicate values', async () => {
    await service.create({
      ...entra,
      scopes: ['email', 'email', ' profile '],
      adminRoleValues: ['OASM.Admin', 'OASM.Admin'],
    });
    expect(rows[0].scopes).toEqual(['openid', 'email', 'profile']);
    expect(rows[0].adminRoleValues).toEqual(['OASM.Admin']);
  });

  it('keeps the stored secret on an empty one and unloads a disabled provider', async () => {
    const { id } = await service.create(entra);
    const stored = rows[0].clientSecret;

    await service.update(id, { clientSecret: '', enabled: false });

    expect(rows[0].clientSecret).toBe(stored);
    expect(getSsoProvider('entra')).toBeUndefined();
  });

  it('clears the tenant when switching to a generic provider', async () => {
    const { id } = await service.create(entra);
    await service.update(id, {
      type: SsoProviderType.OIDC,
      issuerUrl: 'https://idp.example.com/',
    });
    expect(rows[0]).toMatchObject({
      tenantId: null,
      issuerUrl: 'https://idp.example.com',
    });
  });

  it('deletes and unloads, and 404s on an unknown id', async () => {
    const { id } = await service.create(entra);
    await service.remove(id);
    expect(getSsoProvider('entra')).toBeUndefined();
    await expect(service.remove(id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('skips a provider whose secret cannot be decrypted', async () => {
    rows = [
      { ...entra, id: 'x', enabled: true, clientSecret: 'not-ciphertext' } as never,
    ];
    await service.reload();
    expect(getSsoProvider('entra')).toBeUndefined();
  });

  it('does not reload while the table is unchanged', async () => {
    await service.create(entra);
    repository.find.mockClear();

    await service.reload();
    expect(repository.find).not.toHaveBeenCalled();

    rows[0].updatedAt = new Date(Date.UTC(2027, 0, 1));
    rows[0].enabled = false;
    await service.reload();
    expect(repository.find).toHaveBeenCalledTimes(1);
    expect(getSsoProvider('entra')).toBeUndefined();
  });

  it('leaves sign-up off unless asked', async () => {
    await service.create(entra);
    expect(rows[0].allowSignUp).toBe(false);
  });

  it('refuses Google sign-up without required values', async () => {
    const google = {
      ...entra,
      providerId: 'google',
      type: SsoProviderType.GOOGLE,
      tenantId: undefined,
      issuerUrl: 'https://accounts.google.com',
      roleClaim: 'hd',
    };
    await expect(
      service.create({ ...google, allowSignUp: true }),
    ).rejects.toBeInstanceOf(InvalidInputError);

    const { id } = await service.create({
      ...google,
      allowSignUp: true,
      allowedRoleValues: ['example.com'],
    });
    await expect(
      service.update(id, { allowedRoleValues: [] }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('refuses an ID whose removed provider still has linked accounts', async () => {
    const { id } = await service.create(entra);
    await service.remove(id);
    accountProviderIds = ['entra'];

    await expect(
      service.create({
        ...entra,
        type: SsoProviderType.OIDC,
        tenantId: undefined,
        issuerUrl: 'https://idp.example.com',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(rows).toHaveLength(0);
  });

  it('keeps the identity source once people have signed in', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];

    await expect(
      service.update(id, { tenantId: 'fabrikam.onmicrosoft.com' }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      service.update(id, {
        type: SsoProviderType.OIDC,
        issuerUrl: 'https://idp.example.com',
      }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    // Same source, other fields: fine
    await service.update(id, {
      tenantId: 'contoso.onmicrosoft.com',
      name: 'Contoso',
    });
    expect(rows[0].name).toBe('Contoso');
  });

  it('trims the client secret before storing it', async () => {
    const { id } = await service.create({ ...entra, clientSecret: ' secret\n' });
    expect(decrypt(rows[0].clientSecret)).toBe('secret');
    await service.update(id, { clientSecret: '  new  ' });
    expect(decrypt(rows[0].clientSecret)).toBe('new');
    // Whitespace only keeps the stored one
    await service.update(id, { clientSecret: '   ' });
    expect(decrypt(rows[0].clientSecret)).toBe('new');
  });

  it('refuses an issuer URL with a query or fragment', async () => {
    const oidc = {
      ...entra,
      providerId: 'sso',
      type: SsoProviderType.OIDC,
      tenantId: undefined,
    };
    for (const issuerUrl of ['https://idp.example.com/?x=1', 'https://idp.example.com/#a']) {
      await expect(service.create({ ...oidc, issuerUrl })).rejects.toBeInstanceOf(
        InvalidInputError,
      );
    }
  });

  it('signs out the users of a provider that is disabled or deleted', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];

    await service.update(id, { name: 'Contoso' });
    expect(internalAdapter.deleteUserSessions).not.toHaveBeenCalled();

    await service.update(id, { enabled: false });
    expect(internalAdapter.deleteUserSessions).toHaveBeenCalledWith('user-of-entra');

    // Already off: deleting signs nobody out again
    internalAdapter.deleteUserSessions.mockClear();
    await service.remove(id);
    expect(internalAdapter.deleteUserSessions).not.toHaveBeenCalled();
  });

  it('keeps the provider on when signing its users out fails', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];
    internalAdapter.deleteUserSessions.mockRejectedValueOnce(new Error('redis down'));

    repository.save.mockClear();
    await expect(service.update(id, { enabled: false })).rejects.toThrow('redis down');
    // Nothing saved, and the running provider is untouched
    expect(repository.save).not.toHaveBeenCalled();
    expect(getSsoProvider('entra')).toBeDefined();
  });

  it('keeps the sessions of the admin making the change', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];
    await service.update(id, { enabled: false }, 'user-of-entra');
    expect(internalAdapter.deleteUserSessions).not.toHaveBeenCalled();
  });

  it('signs out the users of an enabled provider that is deleted', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];
    await service.remove(id);
    expect(internalAdapter.deleteUserSessions).toHaveBeenCalledWith('user-of-entra');
  });
});
