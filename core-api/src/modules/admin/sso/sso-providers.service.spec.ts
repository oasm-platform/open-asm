import { AUTH_INSTANCE_KEY } from '@/common/constants/app.constants';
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
import { StorageService } from '@/modules/storage/storage.service';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { SsoProvider } from './entities/sso-provider.entity';
import { SsoProvidersService } from './sso-providers.service';

const LOGO_KEY = 'sso-logo-123e4567-e89b-12d3-a456-426614174000.png';
const LOGO_PATH = `system/${LOGO_KEY}`;
const OTHER_LOGO_PATH = 'system/sso-logo-223e4567-e89b-12d3-a456-426614174000.png';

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

  const storage = {
    signStoragePath: jest.fn((path: string) =>
      Promise.resolve(`https://storage.test/${path}`),
    ),
    generateObjectKey: jest.fn(() => LOGO_KEY),
    resolveMimeType: jest.fn((extension?: string) =>
      extension === 'png' ? 'image/png' : undefined,
    ),
    getPresignedUploadUrl: jest.fn(() =>
      Promise.resolve({ url: 'https://upload.test', path: LOGO_PATH, expiresIn: 300 }),
    ),
    headObject: jest.fn(() =>
      Promise.resolve({ contentType: 'image/png', contentLength: 1000 }),
    ),
    deleteFile: jest.fn(() => Promise.resolve()),
  };

  const entraConfig = {
    providerId: 'entra',
    name: 'Microsoft',
    tenantId: 'contoso.onmicrosoft.com',
    clientId: 'client',
    clientSecret: 'secret',
  };
  const entra = { type: SsoProviderType.ENTRA, config: entraConfig };
  const entraWith = (config: Record<string, unknown>) => ({
    type: SsoProviderType.ENTRA,
    config: { ...entraConfig, ...config },
  });
  const oidcConfig = {
    providerId: 'sso',
    name: 'Single sign-on',
    issuerUrl: 'https://idp.example.com',
    clientId: 'client',
    clientSecret: 'secret',
  };
  const oidc = { type: SsoProviderType.OIDC, config: oidcConfig };
  const google = {
    type: SsoProviderType.GOOGLE,
    config: {
      ...oidcConfig,
      providerId: 'google',
      issuerUrl: 'https://accounts.google.com',
      roleClaim: 'hd',
    },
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
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    service = module.get(SsoProvidersService);
  });

  afterEach(async () => {
    rows = [];
    await service.reload();
  });

  it('stores the secret encrypted, never returns it and loads the provider', async () => {
    const created = await service.create(
      entraWith({ roleSync: true, adminRoleValues: ['OASM.Admin'] }),
    );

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
    await service.create(
      entraWith({ allowedRoleValues: ['OASM.User', ' OASM.User '] }),
    );
    expect(rows[0].allowedRoleValues).toEqual(['OASM.User']);
    expect(getSsoProvider('entra')?.allowedRoleValues).toEqual(['OASM.User']);
  });

  it('refuses a taken or reserved provider id', async () => {
    await service.create(entra);
    await expect(service.create(entra)).rejects.toBeInstanceOf(ConflictError);
    await expect(
      service.create(entraWith({ providerId: 'credential' })),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('requires a single tenant for Entra and an issuer for the others', async () => {
    await expect(
      service.create(entraWith({ tenantId: undefined })),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      service.create(entraWith({ tenantId: 'Organizations' })),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      service.create({ ...entra, type: SsoProviderType.OIDC }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('says which field broke which rule', async () => {
    await expect(
      service.create(entraWith({ tenantId: 'common', clientId: '' })),
    ).rejects.toThrow(/tenantId.*clientId|clientId.*tenantId/s);
  });

  it('refuses a config the schema does not know, whatever the type says', async () => {
    await expect(service.create(entraWith({ extra: 1 }))).rejects.toBeInstanceOf(
      InvalidInputError,
    );
    await expect(
      service.create({ type: 'saml' as SsoProviderType, config: entraConfig }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('always requests openid and drops duplicate values', async () => {
    await service.create(
      entraWith({
        scopes: ['email', 'email', ' profile '],
        adminRoleValues: ['OASM.Admin', 'OASM.Admin'],
      }),
    );
    expect(rows[0].scopes).toEqual(['openid', 'email', 'profile']);
    expect(rows[0].adminRoleValues).toEqual(['OASM.Admin']);
  });

  it('refuses role sync with nobody to make an admin', async () => {
    await expect(
      service.create(entraWith({ roleSync: true })),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('keeps the stored secret on an empty one and unloads a disabled provider', async () => {
    const { id } = await service.create(entra);
    const stored = rows[0].clientSecret;

    await service.update(id, { config: { clientSecret: '', enabled: false } });

    expect(rows[0].clientSecret).toBe(stored);
    expect(getSsoProvider('entra')).toBeUndefined();
  });

  it('changes only the fields sent', async () => {
    const { id } = await service.create(entraWith({ pkce: false }));
    await service.update(id, { config: { name: 'Contoso' } });
    expect(rows[0]).toMatchObject({
      name: 'Contoso',
      tenantId: 'contoso.onmicrosoft.com',
      pkce: false,
      clientId: 'client',
    });
  });

  it('checks the result of an update, not only what was sent', async () => {
    const { id } = await service.create(entra);
    await expect(
      service.update(id, { config: { roleSync: true } }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    expect(rows[0].roleSync).toBe(false);
  });

  it('never changes the provider id', async () => {
    const { id } = await service.create(entra);
    await expect(
      service.update(id, { config: { providerId: 'other' } }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    // Sending the same one back, as the console's form does, is fine
    await service.update(id, { config: { providerId: 'entra', name: 'Contoso' } });
    expect(rows[0].name).toBe('Contoso');
  });

  it('clears the tenant when switching to a generic provider', async () => {
    const { id } = await service.create(entra);
    await service.update(id, {
      type: SsoProviderType.OIDC,
      config: { issuerUrl: 'https://idp.example.com/' },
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
      {
        ...entraConfig,
        type: SsoProviderType.ENTRA,
        id: 'x',
        enabled: true,
        clientSecret: 'not-ciphertext',
      } as never,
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
    const withSignUp = {
      ...google,
      config: { ...google.config, allowSignUp: true },
    };
    await expect(service.create(withSignUp)).rejects.toBeInstanceOf(
      InvalidInputError,
    );

    const { id } = await service.create({
      ...withSignUp,
      config: { ...withSignUp.config, allowedRoleValues: ['example.com'] },
    });
    await expect(
      service.update(id, { config: { allowedRoleValues: [] } }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('refuses an ID whose removed provider still has linked accounts', async () => {
    const { id } = await service.create(entra);
    await service.remove(id);
    accountProviderIds = ['entra'];

    await expect(
      service.create({
        type: SsoProviderType.OIDC,
        config: { ...oidcConfig, providerId: 'entra' },
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(rows).toHaveLength(0);
  });

  it('keeps the identity source once people have signed in', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];

    await expect(
      service.update(id, { config: { tenantId: 'fabrikam.onmicrosoft.com' } }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      service.update(id, {
        type: SsoProviderType.OIDC,
        config: { issuerUrl: 'https://idp.example.com' },
      }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    // Same source, other fields: fine
    await service.update(id, {
      config: { tenantId: 'contoso.onmicrosoft.com', name: 'Contoso' },
    });
    expect(rows[0].name).toBe('Contoso');
  });

  it('trims the client secret before storing it', async () => {
    const { id } = await service.create(entraWith({ clientSecret: ' secret\n' }));
    expect(decrypt(rows[0].clientSecret)).toBe('secret');
    await service.update(id, { config: { clientSecret: '  new  ' } });
    expect(decrypt(rows[0].clientSecret)).toBe('new');
    // Whitespace only keeps the stored one
    await service.update(id, { config: { clientSecret: '   ' } });
    expect(decrypt(rows[0].clientSecret)).toBe('new');
  });

  it('refuses an issuer URL with a query or fragment', async () => {
    for (const issuerUrl of ['https://idp.example.com/?x=1', 'https://idp.example.com/#a']) {
      await expect(
        service.create({ ...oidc, config: { ...oidcConfig, issuerUrl } }),
      ).rejects.toBeInstanceOf(InvalidInputError);
    }
  });

  it('signs out the users of a provider that is disabled or deleted', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];

    await service.update(id, { config: { name: 'Contoso' } });
    expect(internalAdapter.deleteUserSessions).not.toHaveBeenCalled();

    await service.update(id, { config: { enabled: false } });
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
    await expect(
      service.update(id, { config: { enabled: false } }),
    ).rejects.toThrow('redis down');
    // Nothing saved, and the running provider is untouched
    expect(repository.save).not.toHaveBeenCalled();
    expect(getSsoProvider('entra')).toBeDefined();
  });

  it('keeps the sessions of the admin making the change', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];
    await service.update(id, { config: { enabled: false } }, 'user-of-entra');
    expect(internalAdapter.deleteUserSessions).not.toHaveBeenCalled();
  });

  it('signs out the users of an enabled provider that is deleted', async () => {
    const { id } = await service.create(entra);
    accountProviderIds = ['entra'];
    await service.remove(id);
    expect(internalAdapter.deleteUserSessions).toHaveBeenCalledWith('user-of-entra');
  });

  describe('clearing fields', () => {
    it('refuses null where a field is not clearable, so enabled never flips back on', async () => {
      const { id } = await service.create(entraWith({ enabled: false }));
      for (const field of ['enabled', 'pkce', 'name', 'clientId', 'tenantId']) {
        await expect(
          service.update(id, { config: { [field]: null } }),
        ).rejects.toBeInstanceOf(InvalidInputError);
      }
      expect(rows[0].enabled).toBe(false);
    });

    it('clears an optional field with null or an empty string', async () => {
      const { id } = await service.create(
        entraWith({ logoPath: LOGO_PATH, allowedRoleValues: ['OASM.User'] }),
      );
      await service.update(id, {
        config: { logoPath: '', allowedRoleValues: null },
      });
      expect(rows[0].metadata).toEqual({});
      expect(rows[0].allowedRoleValues).toEqual([]);
    });

    it('ignores keys that could reach the prototype', async () => {
      const { id } = await service.create(entra);
      await expect(
        service.update(id, JSON.parse('{"config":{"__proto__":{"x":1},"constructor":"y"}}')),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(({} as Record<string, unknown>).x).toBeUndefined();
    });
  });

  describe('logo ownership', () => {
    it('checks the uploaded object again when a logo is saved', async () => {
      storage.headObject.mockResolvedValueOnce({
        contentType: 'text/html',
        contentLength: 10,
      });
      await expect(
        service.create(entraWith({ logoPath: LOGO_PATH })),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(rows).toHaveLength(0);
    });

    it('does not re-check a logo that did not change', async () => {
      const { id } = await service.create(entraWith({ logoPath: LOGO_PATH }));
      storage.headObject.mockClear();
      await service.update(id, { config: { name: 'Contoso' } });
      expect(storage.headObject).not.toHaveBeenCalled();
    });

    it('refuses a logo another provider already uses, so one cannot delete the other’s file', async () => {
      await service.create(entraWith({ logoPath: LOGO_PATH }));
      await expect(
        service.create({
          ...oidc,
          config: { ...oidcConfig, logoPath: LOGO_PATH },
        }),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it('never signs an upload as another content type than its extension says', async () => {
      await expect(
        service.presignLogo({ fileName: 'logo.png', contentType: 'text/html' }),
      ).rejects.toBeInstanceOf(InvalidInputError);
    });
  });

  describe('schemas', () => {
    it('serves the union the console renders and the API validates against', () => {
      const { schema } = service.getSchemas();
      const ids = (schema.oneOf as { $id: string }[]).map((s) => s.$id).sort();
      expect(ids).toEqual(Object.values(SsoProviderType).sort());
    });
  });

  describe('appearance', () => {
    it('keeps the logo in metadata and returns them as fields', async () => {
      const created = await service.create(
        entraWith({ logoPath: LOGO_PATH }),
      );

      expect(rows[0].metadata).toEqual({ logoPath: LOGO_PATH });
      expect(rows[0]).not.toHaveProperty('logoPath');
      expect(created).toMatchObject({
        logoPath: LOGO_PATH,
        logoUrl: `https://storage.test/${LOGO_PATH}`,
      });
    });

    it('stores empty metadata and returns nulls when none is set', async () => {
      const created = await service.create(entra);
      expect(rows[0].metadata).toEqual({});
      expect(created).toMatchObject({ logoPath: null, logoUrl: null });
    });

    it('shows the logo on the sign-in page', async () => {
      await service.create(entraWith({ logoPath: LOGO_PATH }));
      await service.create({
        ...oidc,
        config: { ...oidcConfig, providerId: 'plain' },
      });

      const providers = await service.listPublic();

      expect(providers).toContainEqual({
        providerId: 'entra',
        name: 'Microsoft',
        type: SsoProviderType.ENTRA,
        logoUrl: `https://storage.test/${LOGO_PATH}`,
      });
      expect(providers).toContainEqual({
        providerId: 'plain',
        name: 'Single sign-on',
        type: SsoProviderType.OIDC,
        logoUrl: null,
      });
    });

    it('keeps the sign-in page up when one logo cannot be signed', async () => {
      await service.create(entraWith({ logoPath: LOGO_PATH }));
      storage.signStoragePath.mockRejectedValueOnce(new Error('storage down'));

      await expect(service.listPublic()).resolves.toEqual([
        expect.objectContaining({ providerId: 'entra', logoUrl: null }),
      ]);
    });

    it('refuses a logo outside the system bucket and a button color', async () => {
      await expect(
        service.create(entraWith({ logoPath: 'https://evil.example.com/a.png' })),
      ).rejects.toBeInstanceOf(InvalidInputError);
      await expect(
        service.create(entraWith({ buttonColor: 'red' })),
      ).rejects.toBeInstanceOf(InvalidInputError);
    });

    it('clears a logo with null, and deletes the replaced file', async () => {
      const { id } = await service.create(entraWith({ logoPath: LOGO_PATH }));

      await service.update(id, { config: { logoPath: OTHER_LOGO_PATH } });
      expect(rows[0].metadata.logoPath).toBe(OTHER_LOGO_PATH);
      expect(storage.deleteFile).toHaveBeenCalledWith(LOGO_KEY, 'system');

      storage.deleteFile.mockClear();
      await service.update(id, { config: { name: 'Contoso' } });
      expect(rows[0].metadata.logoPath).toBe(OTHER_LOGO_PATH);
      expect(storage.deleteFile).not.toHaveBeenCalled();

      // null clears a field; leaving it out keeps it
      await service.update(id, { config: { logoPath: null } });
      expect(rows[0].metadata.logoPath).toBeUndefined();
      expect(storage.deleteFile).toHaveBeenCalledWith(
        'sso-logo-223e4567-e89b-12d3-a456-426614174000.png',
        'system',
      );
    });

    it('deletes the logo with the provider, and a failing delete never blocks it', async () => {
      const { id } = await service.create(entraWith({ logoPath: LOGO_PATH }));
      storage.deleteFile.mockRejectedValueOnce(new Error('storage down'));

      await service.remove(id);

      expect(storage.deleteFile).toHaveBeenCalledWith(LOGO_KEY, 'system');
      expect(rows).toHaveLength(0);
    });
  });

  describe('logo upload', () => {
    it('signs an upload into the system bucket behind the sso-logo prefix, images only', async () => {
      const result = await service.presignLogo({ fileName: 'logo.png' });

      expect(storage.generateObjectKey).toHaveBeenCalledWith(
        'logo.png',
        expect.objectContaining({
          prefix: 'sso-logo',
          allowedExtensions: expect.arrayContaining(['png', 'webp']),
        }),
      );
      expect(storage.generateObjectKey.mock.calls[0][1]).not.toEqual(
        expect.objectContaining({
          allowedExtensions: expect.arrayContaining(['svg']),
        }),
      );
      expect(storage.getPresignedUploadUrl).toHaveBeenCalledWith({
        bucket: 'system',
        key: LOGO_KEY,
        contentType: 'image/png',
      });
      expect(result).toEqual({
        uploadUrl: 'https://upload.test',
        key: LOGO_KEY,
        path: LOGO_PATH,
        expiresIn: 300,
      });
    });

    it('hands back the path to put in the config once the upload is checked', async () => {
      await expect(service.confirmLogo({ key: LOGO_KEY })).resolves.toEqual({
        path: LOGO_PATH,
        url: `https://storage.test/${LOGO_PATH}`,
      });
      expect(storage.headObject).toHaveBeenCalledWith('system', LOGO_KEY);
    });

    it.each(['../x.png', 'a/b.png', 'logo.png', 'sso-logo-x.png'])(
      'refuses the key %s',
      async (key) => {
        await expect(service.confirmLogo({ key })).rejects.toBeInstanceOf(
          InvalidInputError,
        );
        expect(storage.headObject).not.toHaveBeenCalled();
      },
    );

    it('refuses an object that is not the image its extension says, or is too big', async () => {
      storage.headObject.mockResolvedValueOnce({
        contentType: 'image/svg+xml',
        contentLength: 10,
      });
      await expect(service.confirmLogo({ key: LOGO_KEY })).rejects.toBeInstanceOf(
        InvalidInputError,
      );
      storage.headObject.mockResolvedValueOnce({
        contentType: 'image/png',
        contentLength: 5 * 1024 * 1024 + 1,
      });
      await expect(service.confirmLogo({ key: LOGO_KEY })).rejects.toBeInstanceOf(
        InvalidInputError,
      );
    });
  });
});
