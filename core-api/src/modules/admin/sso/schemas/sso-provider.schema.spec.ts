import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import {
  ssoProviderSchema,
  ssoSchemaFor,
  validateSsoConfig,
} from './sso-provider.schema';

const entra = {
  type: SsoProviderType.ENTRA,
  providerId: 'entra',
  name: 'Microsoft',
  tenantId: 'contoso.onmicrosoft.com',
  clientId: 'client',
  clientSecret: 'secret',
};

const oidc = {
  type: SsoProviderType.OIDC,
  providerId: 'sso',
  name: 'Single sign-on',
  issuerUrl: 'https://idp.example.com',
  clientId: 'client',
  clientSecret: 'secret',
};

const google = {
  ...oidc,
  type: SsoProviderType.GOOGLE,
  providerId: 'google',
  issuerUrl: 'https://accounts.google.com',
};

describe('SSO provider schemas', () => {
  it('declares one schema per provider type, keyed by its $id', () => {
    const ids = ssoProviderSchema.oneOf.map((schema) => schema.$id).sort();
    expect(ids).toEqual(Object.values(SsoProviderType).sort());
    for (const type of Object.values(SsoProviderType)) {
      const schema = ssoSchemaFor(type);
      expect(schema.properties.type).toEqual(
        expect.objectContaining({ const: type }),
      );
      expect(schema.title).toBeTruthy();
      expect(schema.icon).toMatch(/^\/static\/images\/sso\/.+\.svg$/);
    }
  });

  it('starts the Google form with its fixed issuer, since nobody has another to type', () => {
    expect(ssoSchemaFor(SsoProviderType.GOOGLE).properties.issuerUrl).toEqual(
      expect.objectContaining({ default: 'https://accounts.google.com' }),
    );
    expect(
      ssoSchemaFor(SsoProviderType.OKTA).properties.issuerUrl,
    ).not.toHaveProperty('default');
  });

  it('gives the tenant id no placeholder: an all-zero uuid reads as a real value', () => {
    expect(
      ssoSchemaFor(SsoProviderType.ENTRA).properties.tenantId,
    ).not.toHaveProperty('ui:placeholder');
  });

  it('lists the endpoint field right after the name, for the form', () => {
    for (const schema of ssoProviderSchema.oneOf) {
      const keys = Object.keys(schema.properties);
      expect(keys.slice(0, 4)).toEqual([
        'type',
        'providerId',
        'name',
        schema.$id === SsoProviderType.ENTRA ? 'tenantId' : 'issuerUrl',
      ]);
    }
  });

  it('marks the client secret as a password field', () => {
    for (const schema of ssoProviderSchema.oneOf) {
      expect(schema.properties.clientSecret['ui:widget']).toBe('password');
    }
  });

  it('accepts a minimal valid config of every type', () => {
    expect(validateSsoConfig(entra)).toEqual({ valid: true, errors: [] });
    expect(validateSsoConfig(oidc).valid).toBe(true);
    expect(validateSsoConfig({ ...oidc, type: SsoProviderType.OKTA }).valid).toBe(true);
    expect(validateSsoConfig({ ...oidc, type: SsoProviderType.KEYCLOAK }).valid).toBe(
      true,
    );
    expect(validateSsoConfig(google).valid).toBe(true);
  });

  describe('endpoint', () => {
    it('needs a tenant for Entra and an issuer for the others', () => {
      expect(validateSsoConfig({ ...entra, tenantId: undefined }).valid).toBe(false);
      expect(validateSsoConfig({ ...oidc, issuerUrl: undefined }).valid).toBe(false);
    });

    it('does not take the other type’s endpoint field', () => {
      expect(validateSsoConfig({ ...entra, issuerUrl: 'https://x.example.com' }).valid).toBe(
        false,
      );
      expect(validateSsoConfig({ ...oidc, tenantId: 'contoso' }).valid).toBe(false);
    });

    it.each([
      'common',
      'Organizations',
      'CONSUMERS',
      '9188040d-6c67-4c5b-b112-36a304b66dad',
    ])(
      'refuses the multi-tenant Entra endpoint %s',
      (tenantId) => {
        expect(validateSsoConfig({ ...entra, tenantId }).valid).toBe(false);
      },
    );

    it('still takes a tenant that merely contains one of those words', () => {
      expect(validateSsoConfig({ ...entra, tenantId: 'common-bank.com' }).valid).toBe(true);
    });

    it.each([
      'http://idp.example.com',
      'https://idp.example.com/?x=1',
      'https://idp.example.com/#a',
      'idp.example.com',
      'https:///x',
      'https://user:pass@idp.example.com',
      'https://idp.example.com:99999x',
    ])('refuses the issuer URL %s', (issuerUrl) => {
      expect(validateSsoConfig({ ...oidc, issuerUrl }).valid).toBe(false);
    });
  });

  describe('issuers that would bypass a type’s own guard', () => {
    it.each([
      'https://login.microsoftonline.com/common/v2.0',
      'https://login.microsoftonline.com/organizations/v2.0',
      'https://login.microsoftonline.com/consumers/v2.0',
    ])('refuses %s on every type but Entra', (issuerUrl) => {
      for (const type of [
        SsoProviderType.OIDC,
        SsoProviderType.OKTA,
        SsoProviderType.KEYCLOAK,
        SsoProviderType.GOOGLE,
      ]) {
        expect(validateSsoConfig({ ...oidc, type, issuerUrl }).valid).toBe(false);
      }
    });

    it('keeps Google’s issuer for the Google type, whose sign-up is gated', () => {
      for (const type of [
        SsoProviderType.OIDC,
        SsoProviderType.OKTA,
        SsoProviderType.KEYCLOAK,
      ]) {
        expect(
          validateSsoConfig({ ...oidc, type, issuerUrl: 'https://accounts.google.com' })
            .valid,
        ).toBe(false);
      }
      expect(validateSsoConfig(google).valid).toBe(true);
    });

    it('still takes a tenant-specific Microsoft issuer', () => {
      expect(
        validateSsoConfig({
          ...oidc,
          issuerUrl: 'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0',
        }).valid,
      ).toBe(true);
    });
  });

  describe('role rules', () => {
    it('needs admin values while role sync is on', () => {
      expect(validateSsoConfig({ ...entra, roleSync: true }).valid).toBe(false);
      expect(
        validateSsoConfig({
          ...entra,
          roleSync: true,
          adminRoleValues: ['OASM.Admin'],
        }).valid,
      ).toBe(true);
    });
  });

  describe('Google sign-up', () => {
    it('needs required values once sign-up is on', () => {
      const result = validateSsoConfig({ ...google, allowSignUp: true });
      expect(result.valid).toBe(false);
      expect(result.errors.join(' ')).toContain('allowedRoleValues');
      expect(
        validateSsoConfig({ ...google, allowSignUp: true, allowedRoleValues: [] }).valid,
      ).toBe(false);
      expect(
        validateSsoConfig({
          ...google,
          allowSignUp: true,
          allowedRoleValues: ['example.com'],
        }).valid,
      ).toBe(true);
    });

    it('does not apply to the other types', () => {
      expect(validateSsoConfig({ ...oidc, allowSignUp: true }).valid).toBe(true);
    });
  });

  describe('appearance', () => {
    it('takes a logo path in the system bucket', () => {
      expect(
        validateSsoConfig({
          ...oidc,
          logoPath: 'system/sso-logo-123e4567-e89b-12d3-a456-426614174000.png',
        }).valid,
      ).toBe(true);
    });

    it('has no button color: sign-in buttons use the app theme', () => {
      expect(ssoSchemaFor(SsoProviderType.OIDC).properties).not.toHaveProperty(
        'buttonColor',
      );
      expect(validateSsoConfig({ ...oidc, buttonColor: '#0078d4' }).valid).toBe(false);
    });

    it('refuses an svg logo, which runs script when opened directly', () => {
      expect(
        validateSsoConfig({
          ...oidc,
          logoPath: 'system/sso-logo-123e4567-e89b-12d3-a456-426614174000.svg',
        }).valid,
      ).toBe(false);
    });

    it.each([
      'https://evil.example.com/logo.png',
      'system/other-file.png',
      'system/../secret.png',
      'default/sso-logo-123e4567-e89b-12d3-a456-426614174000.png',
    ])('refuses the logo path %s', (logoPath) => {
      expect(validateSsoConfig({ ...oidc, logoPath }).valid).toBe(false);
    });
  });

  it('refuses unknown fields and a malformed provider id', () => {
    expect(validateSsoConfig({ ...oidc, extra: 1 }).valid).toBe(false);
    expect(validateSsoConfig({ ...oidc, providerId: 'Bad Id' }).valid).toBe(false);
  });

  it('gives each preset its own starting values', () => {
    const entraDefaults = ssoSchemaFor(SsoProviderType.ENTRA).properties;
    expect(entraDefaults.roleSync.default).toBe(true);
    expect(entraDefaults.adminRoleValues.default).toEqual(['OASM.Admin']);
    expect(ssoSchemaFor(SsoProviderType.GOOGLE).properties.roleClaim.default).toBe('hd');
    expect(ssoSchemaFor(SsoProviderType.OIDC).properties.roleSync.default).toBe(false);
  });
});
