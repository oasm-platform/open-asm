import type { TFunction } from '@/lib/i18n-dictionary';
import type { SsoProviderResponseDto } from '@/services/apis/gen/queries';
import { describe, expect, it } from 'vitest';
import { LOGO, entra, google, okta, schemaUnion } from './sso-schema.fixture';
import {
  buildCreateRequest,
  buildUpdateRequest,
  initialValues,
  reseedValues,
  ssoErrorMessage,
  ssoTypeSchemas,
  validateSsoValues,
  valuesFromProvider,
  type SsoFormValues,
  type SsoTypeSchema,
} from './sso-form';

const filled = (schema: SsoTypeSchema, extra: SsoFormValues = {}): SsoFormValues => ({
  ...initialValues(schema),
  clientId: 'client-id',
  clientSecret: 'client-secret',
  ...(schema.$id === 'entra'
    ? { tenantId: 'contoso.onmicrosoft.com' }
    : { issuerUrl: 'https://accounts.example.com' }),
  ...extra,
});

const errorsOf = (
  schema: SsoTypeSchema,
  values: SsoFormValues,
  editing = false,
) => validateSsoValues(schema, values, { editing });

const stored = (overrides: Partial<SsoProviderResponseDto> = {}): SsoProviderResponseDto => ({
  id: 'id-1',
  providerId: 'entra',
  name: 'Microsoft',
  type: 'entra',
  tenantId: 'contoso.onmicrosoft.com',
  issuerUrl: null,
  clientId: 'client-id',
  hasClientSecret: true,
  scopes: ['openid', 'profile'],
  enabled: true,
  pkce: true,
  allowSignUp: true,
  allowAccountLinking: false,
  roleSync: true,
  roleClaim: 'roles',
  adminRoleValues: ['OASM.Admin'],
  allowedRoleValues: [],
  logoPath: LOGO,
  logoUrl: 'https://cdn.example.com/logo.png',
  callbackUrl: null,
  callbackPath: '/api/auth/oauth2/callback/entra',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('ssoTypeSchemas', () => {
  it('lists the oneOf entries in the API order', () => {
    expect(ssoTypeSchemas(schemaUnion).map((s) => s.$id)).toEqual(['entra', 'google', 'okta']);
  });

  it('ignores anything that is not a provider schema', () => {
    expect(ssoTypeSchemas(undefined)).toEqual([]);
    expect(ssoTypeSchemas({ oneOf: [null, { $id: 5 }, { $id: 'x' }, entra] })).toEqual([entra]);
  });
});

describe('initialValues', () => {
  it('starts Entra with its role setup and sign-up on', () => {
    expect(initialValues(entra)).toMatchObject({
      providerId: 'entra',
      name: 'Microsoft',
      enabled: true,
      scopes: ['openid', 'profile', 'email'],
      pkce: true,
      allowSignUp: true,
      roleSync: true,
      roleClaim: 'roles',
      adminRoleValues: ['OASM.Admin'],
      allowedRoleValues: ['OASM.User'],
      tenantId: '',
      clientSecret: '',
      logoPath: '',
    });
  });

  it('starts Google without sign-up or role sync, on the hd claim', () => {
    expect(initialValues(google)).toMatchObject({
      providerId: 'google',
      allowSignUp: false,
      roleSync: false,
      roleClaim: 'hd',
      adminRoleValues: [],
      allowedRoleValues: [],
      issuerUrl: '',
    });
    expect(initialValues(google)).not.toHaveProperty('tenantId');
    expect(initialValues(google)).not.toHaveProperty('type');
  });

  it('renders fields in the schema order, without the type', () => {
    expect(Object.keys(initialValues(entra))).toEqual(
      Object.keys(entra.properties).filter((key) => key !== 'type'),
    );
  });

  it('hands out its own copy of a default list', () => {
    const values = initialValues(entra);
    (values.scopes as string[]).push('extra');
    expect(initialValues(entra).scopes).toEqual(['openid', 'profile', 'email']);
  });
});

describe('valuesFromProvider', () => {
  it('maps the stored provider and leaves the secret empty', () => {
    const values = valuesFromProvider(entra, stored());
    expect(values).toMatchObject({
      providerId: 'entra',
      tenantId: 'contoso.onmicrosoft.com',
      clientSecret: '',
      scopes: ['openid', 'profile'],
      logoPath: LOGO,
    });
  });

  it('turns a null into an empty text', () => {
    const values = valuesFromProvider(
      google,
      stored({ type: 'google', tenantId: null, issuerUrl: null, logoPath: null }),
    );
    expect(values).toMatchObject({ issuerUrl: '', logoPath: '' });
  });
});

describe('reseedValues', () => {
  it('takes the new type defaults on create', () => {
    const current = filled(entra);
    const next = reseedValues(google, current, { editing: false, touched: new Set() });
    expect(next).toMatchObject({
      providerId: 'google',
      name: 'Google',
      roleClaim: 'hd',
      roleSync: false,
      allowSignUp: false,
      adminRoleValues: [],
      allowedRoleValues: [],
      // typed by the admin, no default to take
      clientId: 'client-id',
      clientSecret: 'client-secret',
      issuerUrl: '',
    });
    expect(next).not.toHaveProperty('tenantId');
  });

  it('keeps what the admin touched on create', () => {
    const current = filled(entra, { name: 'Contoso login', providerId: 'contoso' });
    const next = reseedValues(okta, current, {
      editing: false,
      touched: new Set(['name', 'providerId']),
    });
    expect(next).toMatchObject({ name: 'Contoso login', providerId: 'contoso', roleClaim: 'groups' });
  });

  it('never overwrites a value of an edited provider', () => {
    const current = valuesFromProvider(entra, stored({ roleClaim: 'custom-roles', allowSignUp: false }));
    const next = reseedValues(google, current, { editing: true, touched: new Set() });
    expect(next).toMatchObject({
      providerId: 'entra',
      name: 'Microsoft',
      roleClaim: 'custom-roles',
      roleSync: true,
      allowSignUp: false,
      adminRoleValues: ['OASM.Admin'],
      issuerUrl: '',
    });
  });
});

describe('buildCreateRequest', () => {
  it('sends the type and the flat config', () => {
    const request = buildCreateRequest(entra, filled(entra));
    expect(request.type).toBe('entra');
    expect(request.config).toEqual({
      providerId: 'entra',
      name: 'Microsoft',
      enabled: true,
      clientId: 'client-id',
      clientSecret: 'client-secret',
      scopes: ['openid', 'profile', 'email'],
      pkce: true,
      allowSignUp: true,
      allowAccountLinking: false,
      roleSync: true,
      roleClaim: 'roles',
      adminRoleValues: ['OASM.Admin'],
      allowedRoleValues: ['OASM.User'],
      tenantId: 'contoso.onmicrosoft.com',
    });
  });

  it('never sends an empty text', () => {
    const { config } = buildCreateRequest(
      google,
      filled(google, { roleClaim: '  ', logoPath: '' }),
    );
    for (const value of Object.values(config)) expect(value).not.toBe('');
    expect(config).not.toHaveProperty('logoPath');
    expect(config).not.toHaveProperty('roleClaim');
    expect(config).not.toHaveProperty('tenantId');
  });

  it('trims, drops blanks and de-duplicates list items', () => {
    const { config } = buildCreateRequest(
      entra,
      filled(entra, { scopes: [' openid ', '', 'email', 'openid'], name: '  Contoso ' }),
    );
    expect(config.scopes).toEqual(['openid', 'email']);
    expect(config.name).toBe('Contoso');
  });

  it('keeps an emptied list as an empty list', () => {
    const { config } = buildCreateRequest(google, filled(google, { allowedRoleValues: [''] }));
    expect(config.allowedRoleValues).toEqual([]);
  });

  it('sends the logo path the admin set', () => {
    const { config } = buildCreateRequest(
      entra,
      filled(entra, { logoPath: LOGO }),
    );
    expect(config).toMatchObject({ logoPath: LOGO });
  });
});

describe('buildUpdateRequest', () => {
  const edited = () => valuesFromProvider(entra, stored());

  it('leaves out an empty secret so the stored one stays', () => {
    const { config } = buildUpdateRequest(entra, edited(), stored());
    expect(config).not.toHaveProperty('clientSecret');
    expect(config.providerId).toBe('entra');
  });

  it('sends a new secret', () => {
    const { config } = buildUpdateRequest(
      entra,
      { ...edited(), clientSecret: ' fresh ' },
      stored(),
    );
    expect(config.clientSecret).toBe('fresh');
  });

  it('clears a logo the admin removed with null', () => {
    const { config } = buildUpdateRequest(
      entra,
      { ...edited(), logoPath: '' },
      stored(),
    );
    expect(config.logoPath).toBeNull();
  });

  it('does not null what was never stored', () => {
    const { config } = buildUpdateRequest(
      entra,
      { ...edited(), logoPath: '' },
      stored({ logoPath: null }),
    );
    expect(config).not.toHaveProperty('logoPath');
  });

  it('never sends an empty text', () => {
    const { config } = buildUpdateRequest(
      entra,
      { ...edited(), tenantId: '', logoPath: '' },
      stored(),
    );
    for (const value of Object.values(config)) expect(value).not.toBe('');
  });

  it('sends null for nothing but the logo', () => {
    const { config } = buildUpdateRequest(
      entra,
      { ...edited(), tenantId: '', roleClaim: '', logoPath: '' },
      stored(),
    );
    expect(Object.keys(config).filter((key) => config[key] === null).sort()).toEqual(['logoPath']);
    expect(config).not.toHaveProperty('roleClaim');
  });

  it('sends only fields of the schema, never response-only ones', () => {
    const { config } = buildUpdateRequest(entra, edited(), stored());
    for (const key of ['id', 'hasClientSecret', 'logoUrl', 'callbackUrl', 'callbackPath', 'createdAt', 'updatedAt', 'type']) {
      expect(config).not.toHaveProperty(key);
    }
  });

  it('sends the lists as they are, empty ones too', () => {
    const { config } = buildUpdateRequest(
      entra,
      { ...edited(), adminRoleValues: [], allowedRoleValues: [''] },
      stored(),
    );
    expect(config.adminRoleValues).toEqual([]);
    expect(config.allowedRoleValues).toEqual([]);
  });

  it('carries the type, which may change', () => {
    const request = buildUpdateRequest(
      google,
      { ...valuesFromProvider(google, stored()), issuerUrl: 'https://accounts.google.com' },
      stored(),
    );
    expect(request.type).toBe('google');
    expect(request.config).not.toHaveProperty('tenantId');
    expect(request.config.issuerUrl).toBe('https://accounts.google.com');
  });
});

describe('validateSsoValues', () => {
  it('accepts a filled form of every type', () => {
    expect(errorsOf(entra, filled(entra))).toEqual({});
    expect(errorsOf(google, filled(google))).toEqual({});
    expect(errorsOf(okta, filled(okta))).toEqual({});
  });

  it('requires the client id, the secret and the tenant on create', () => {
    const errors = errorsOf(entra, initialValues(entra));
    expect(Object.keys(errors).sort()).toEqual(['clientId', 'clientSecret', 'tenantId']);
    expect(errors.clientId.keyword).toBe('required');
  });

  it('lets an edit leave the secret empty', () => {
    const values = valuesFromProvider(entra, stored());
    expect(errorsOf(entra, values, true)).toEqual({});
    expect(errorsOf(entra, values, false).clientSecret?.keyword).toBe('required');
  });

  it.each([
    'common',
    'organizations',
    'consumers',
    'Common',
    'ORGANIZATIONS',
    '9188040d-6c67-4c5b-b112-36a304b66dad',
    '9188040D-6C67-4C5B-B112-36A304B66DAD',
  ])(
    'refuses the multi-tenant Entra id %s',
    (tenantId) => {
      const errors = errorsOf(entra, filled(entra, { tenantId }));
      expect(errors.tenantId?.keyword).toBe('pattern');
    },
  );

  it('accepts a tenant id that only starts with common', () => {
    expect(errorsOf(entra, filled(entra, { tenantId: 'common-corp.onmicrosoft.com' }))).toEqual({});
  });

  it('refuses an http issuer', () => {
    const errors = errorsOf(google, filled(google, { issuerUrl: 'http://accounts.google.com' }));
    expect(errors.issuerUrl?.keyword).toBe('pattern');
  });

  it('refuses an issuer with a query or fragment', () => {
    expect(
      errorsOf(okta, filled(okta, { issuerUrl: 'https://org.okta.com?x=1' })).issuerUrl,
    ).toBeDefined();
    expect(
      errorsOf(okta, filled(okta, { issuerUrl: 'https://org.okta.com/#frag' })).issuerUrl,
    ).toBeDefined();
  });

  it('refuses an issuer without a host or with userinfo', () => {
    for (const issuerUrl of ['https://', 'https:///realm', 'https://user:pass@idp.example.com']) {
      expect(errorsOf(okta, filled(okta, { issuerUrl })).issuerUrl?.keyword).toBe('pattern');
    }
    expect(errorsOf(okta, filled(okta, { issuerUrl: 'https://idp.example.com:8443/realms/x' }))).toEqual({});
  });

  it('refuses the multi-tenant Microsoft issuers behind a generic type', () => {
    for (const tenant of ['common', 'Organizations', 'consumers', '9188040d-6c67-4c5b-b112-36a304b66dad']) {
      const issuerUrl = `https://login.microsoftonline.com/${tenant}/v2.0`;
      expect(errorsOf(okta, filled(okta, { issuerUrl })).issuerUrl?.keyword).toBe('not');
      expect(errorsOf(google, filled(google, { issuerUrl })).issuerUrl?.keyword).toBe('not');
    }
    expect(
      errorsOf(okta, filled(okta, { issuerUrl: 'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0' })),
    ).toEqual({});
  });

  it('keeps the Google issuer for the Google type', () => {
    const issuerUrl = 'https://accounts.google.com';
    expect(errorsOf(okta, filled(okta, { issuerUrl })).issuerUrl?.keyword).toBe('not');
    expect(errorsOf(google, filled(google, { issuerUrl }))).toEqual({});
  });

  it('refuses an issuer that is not a URL', () => {
    expect(errorsOf(okta, filled(okta, { issuerUrl: 'not a url' })).issuerUrl).toBeDefined();
  });

  it('needs a Workspace domain for Google sign-up', () => {
    const errors = errorsOf(google, filled(google, { allowSignUp: true, allowedRoleValues: [] }));
    expect(errors.allowedRoleValues).toMatchObject({ keyword: 'minItems' });
    expect(errorsOf(google, filled(google, { allowSignUp: true, allowedRoleValues: ['example.com'] }))).toEqual({});
  });

  it('does not ask Okta for a required value on sign-up', () => {
    expect(errorsOf(okta, filled(okta, { allowSignUp: true }))).toEqual({});
  });

  it('needs an admin value when roles are synced', () => {
    const errors = errorsOf(okta, filled(okta, { roleSync: true, adminRoleValues: [' '] }));
    expect(errors.adminRoleValues).toMatchObject({ keyword: 'minItems' });
    expect(errorsOf(okta, filled(okta, { roleSync: true, adminRoleValues: ['admins'] }))).toEqual({});
  });

  it('only accepts an uploaded logo path', () => {
    expect(errorsOf(entra, filled(entra, { logoPath: LOGO }))).toEqual({});
    for (const logoPath of [
      'https://evil.example/x.png',
      'system/../x.png',
      'system/sso-logo-1.png',
      LOGO.replace('.png', '.svg'),
    ]) {
      expect(errorsOf(entra, filled(entra, { logoPath })).logoPath?.keyword).toBe('pattern');
    }
  });

  it('checks the provider id, the name length and the scopes', () => {
    const errors = errorsOf(
      entra,
      filled(entra, { providerId: 'Bad Id', name: 'x'.repeat(61), scopes: ['has space'] }),
    );
    expect(errors.providerId?.keyword).toBe('pattern');
    expect(errors.name?.keyword).toBe('maxLength');
    expect(errors.scopes?.keyword).toBe('pattern');
  });

  it('checks the role claim', () => {
    expect(errorsOf(entra, filled(entra, { roleClaim: 'realm_access.roles' }))).toEqual({});
    expect(errorsOf(entra, filled(entra, { roleClaim: 'bad claim' })).roleClaim?.keyword).toBe('pattern');
  });

  it('reports a field once, even when several rules fail', () => {
    const errors = errorsOf(entra, filled(entra, { tenantId: 'common' }));
    expect(Object.keys(errors)).toEqual(['tenantId']);
  });

  it('compiles a refetched copy of the same schema', () => {
    const copy = JSON.parse(JSON.stringify(entra)) as SsoTypeSchema;
    expect(errorsOf(copy, filled(entra))).toEqual({});
    expect(errorsOf(entra, filled(entra))).toEqual({});
  });
});

describe('ssoErrorMessage', () => {
  const dictionary: Record<string, string> = {
    'admin.sso.error.required': 'Required',
    'admin.sso.error.pattern': 'Invalid format',
    'admin.sso.error.pattern.tenantId': 'Use your own tenant',
    'admin.sso.error.not.issuerUrl': 'Issuer not allowed here',
    'admin.sso.error.maxLength': 'At most {max} characters',
    'admin.sso.error.invalid': 'Invalid value',
  };
  const t: TFunction = (key, vars) =>
    Object.entries(vars ?? {}).reduce(
      (text, [name, value]) => text.replace(`{${name}}`, String(value)),
      dictionary[key] ?? key,
    );
  const error = (keyword: string, params: Record<string, unknown> = {}, message?: string) => ({
    keyword,
    params,
    message,
  });

  it('prefers the message of the field over the one of the keyword', () => {
    expect(ssoErrorMessage(t, 'tenantId', error('pattern'))).toBe('Use your own tenant');
    expect(ssoErrorMessage(t, 'roleClaim', error('pattern'))).toBe('Invalid format');
  });

  it('explains a refused issuer on its field', () => {
    expect(ssoErrorMessage(t, 'issuerUrl', error('not'))).toBe('Issuer not allowed here');
  });

  it('fills in the limit', () => {
    expect(ssoErrorMessage(t, 'name', error('maxLength', { limit: 60 }))).toBe('At most 60 characters');
  });

  it('treats a one character minimum as required', () => {
    expect(ssoErrorMessage(t, 'name', error('minLength', { limit: 1 }))).toBe('Required');
  });

  it('falls back to the raw message, then to a generic one', () => {
    expect(ssoErrorMessage(t, 'x', error('enum', {}, 'must be equal to one of the allowed values'))).toBe(
      'must be equal to one of the allowed values',
    );
    expect(ssoErrorMessage(t, 'x', error('enum'))).toBe('Invalid value');
  });
});
