import { Role } from '@/common/enums/enum';
import {
  applySsoProviders,
  claimValues,
  decodeJwtClaims,
  discoveryUrlFor,
  getSsoProvider,
  isEmailVerified,
  roleFromClaims,
  ssoOAuthConfigs,
  SsoProviderType,
  takePendingRole,
  type SsoRuntimeProvider,
} from './sso-registry';

const jwt = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

const provider = (
  overrides: Partial<SsoRuntimeProvider> = {},
): SsoRuntimeProvider => ({
  providerId: 'entra',
  type: SsoProviderType.ENTRA,
  tenantId: 'contoso.onmicrosoft.com',
  issuerUrl: null,
  clientId: 'client-1',
  clientSecret: 'secret',
  scopes: ['openid', 'profile', 'email'],
  pkce: true,
  allowSignUp: true,
  allowAccountLinking: false,
  roleSync: true,
  roleClaim: 'roles',
  adminRoleValues: ['OASM.Admin'],
  allowedRoleValues: [],
  ...overrides,
});

describe('sso-registry', () => {
  afterEach(() => applySsoProviders([]));

  it('builds the discovery URL from the Entra tenant or the issuer', () => {
    expect(discoveryUrlFor(provider())).toBe(
      'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0/.well-known/openid-configuration',
    );
    expect(
      discoveryUrlFor({
        type: SsoProviderType.OIDC,
        tenantId: null,
        issuerUrl: 'https://idp.example.com/realms/oasm/',
      }),
    ).toBe(
      'https://idp.example.com/realms/oasm/.well-known/openid-configuration',
    );
  });

  it('decodes a JWT payload and ignores garbage', () => {
    expect(decodeJwtClaims(jwt({ sub: 'a' }))).toEqual({ sub: 'a' });
    expect(decodeJwtClaims('nope')).toEqual({});
    expect(decodeJwtClaims('a.!!!.b')).toEqual({});
    expect(decodeJwtClaims(undefined)).toEqual({});
  });

  it('reads nested claims as string lists', () => {
    const claims = { realm_access: { roles: ['admin', 1] }, group: 'ops' };
    expect(claimValues(claims, 'realm_access.roles')).toEqual(['admin']);
    expect(claimValues(claims, 'group')).toEqual(['ops']);
    expect(claimValues(claims, 'missing.path')).toEqual([]);
  });

  it('maps the admin value to the admin role and anything else to user', () => {
    const p = provider();
    expect(roleFromClaims({ roles: ['OASM.Admin'] }, p)).toBe(Role.ADMIN);
    expect(roleFromClaims({ roles: ['OASM.User'] }, p)).toBe(Role.USER);
    expect(roleFromClaims({}, p)).toBe(Role.USER);
  });

  it('swaps the providers in the same array better-auth holds', () => {
    const array = ssoOAuthConfigs;
    applySsoProviders([provider(), provider({ providerId: 'google' })]);
    expect(ssoOAuthConfigs).toBe(array);
    expect(ssoOAuthConfigs.map((c) => c.providerId)).toEqual([
      'entra',
      'google',
    ]);
    expect(getSsoProvider('google')).toBeDefined();
    applySsoProviders([]);
    expect(ssoOAuthConfigs).toHaveLength(0);
    expect(getSsoProvider('google')).toBeUndefined();
  });

  it('turns off sign-up for providers that do not allow it', () => {
    applySsoProviders([provider({ allowSignUp: false })]);
    expect(ssoOAuthConfigs[0].disableSignUp).toBe(true);
  });

  describe('Entra user info', () => {
    const getUserInfo = (p: SsoRuntimeProvider) => {
      applySsoProviders([p]);
      return ssoOAuthConfigs[0].getUserInfo!;
    };

    it('reads the ID token and remembers the role for the session hook', async () => {
      const info = await getUserInfo(provider())({
        idToken: jwt({
          aud: 'client-1',
          oid: 'oid-1',
          sub: 'pairwise',
          preferred_username: 'Jane@Contoso.com',
          name: 'Jane',
          roles: ['OASM.Admin'],
        }),
      });
      expect(info).toMatchObject({
        id: 'oid-1',
        email: 'jane@contoso.com',
        name: 'Jane',
        emailVerified: true,
      });
      expect(takePendingRole('entra', 'oid-1')).toBe(Role.ADMIN);
      // Taken once
      expect(takePendingRole('entra', 'oid-1')).toBeUndefined();
    });

    it('remembers no role when role sync is off', async () => {
      await getUserInfo(provider({ roleSync: false }))({
        idToken: jwt({ aud: 'client-1', oid: 'oid-2', email: 'a@b.c' }),
      });
      expect(takePendingRole('entra', 'oid-2')).toBeUndefined();
    });

    it('refuses an ID token issued to another client', async () => {
      await expect(
        getUserInfo(provider())({
          idToken: jwt({ aud: 'other', oid: 'x', email: 'a@b.c' }),
        }),
      ).resolves.toBeNull();
    });

    it('refuses a token without an allowed or admin role when roles are required', async () => {
      const p = provider({ allowedRoleValues: ['OASM.User'] });
      const token = (roles?: string[]) =>
        jwt({ aud: 'client-1', oid: 'o', email: 'a@b.c', ...(roles && { roles }) });
      await expect(getUserInfo(p)({ idToken: token() })).resolves.toBeNull();
      await expect(
        getUserInfo(p)({ idToken: token(['Other']) }),
      ).resolves.toBeNull();
      await expect(
        getUserInfo(p)({ idToken: token(['OASM.User']) }),
      ).resolves.toMatchObject({ id: 'o' });
      await expect(
        getUserInfo(p)({ idToken: token(['OASM.Admin']) }),
      ).resolves.toMatchObject({ id: 'o' });
    });

    it('trusts an Entra address unless xms_edov says it is unverified', async () => {
      const token = (extra: Record<string, unknown>) =>
        jwt({ aud: 'client-1', oid: 'o', email: 'a@b.c', ...extra });
      await expect(
        getUserInfo(provider())({ idToken: token({ xms_edov: false }) }),
      ).resolves.toMatchObject({ emailVerified: false });
      await expect(
        getUserInfo(provider())({ idToken: token({ xms_edov: true }) }),
      ).resolves.toMatchObject({ emailVerified: true });
    });

    it('refuses a token without an email', async () => {
      await expect(
        getUserInfo(provider())({
          idToken: jwt({ aud: 'client-1', oid: 'x' }),
        }),
      ).resolves.toBeNull();
    });
  });

  it('treats an address as verified only on an explicit claim outside Entra', () => {
    expect(isEmailVerified({}, SsoProviderType.OIDC)).toBe(false);
    expect(isEmailVerified({ email_verified: false }, SsoProviderType.OKTA)).toBe(false);
    expect(isEmailVerified({ email_verified: true }, SsoProviderType.GOOGLE)).toBe(true);
    expect(isEmailVerified({ email_verified: 'true' }, SsoProviderType.KEYCLOAK)).toBe(true);
    expect(isEmailVerified({}, SsoProviderType.ENTRA)).toBe(true);
    expect(isEmailVerified({ xms_edov: false }, SsoProviderType.ENTRA)).toBe(false);
  });
});
