import type { SsoTypeSchema } from './sso-form';

/**
 * Test copy of the schemas the API serves at `GET /admin/sso-providers/schemas`
 * (core-api/src/modules/admin/sso/schemas): the console renders and validates
 * whatever the API sends, so the specs build the same shapes.
 */

/** `word` matched in any letter case, as the API writes its patterns */
const anyCase = (word: string) =>
  [...word]
    .map((c) =>
      /[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c === '.' ? '\\.' : c,
    )
    .join('');

const MULTI_TENANT = ['common', 'organizations', 'consumers'];
const CONSUMERS_GUID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const TENANT_PATTERN = `^(?!(?:${[...MULTI_TENANT, CONSUMERS_GUID].map(anyCase).join('|')})$)[A-Za-z0-9][A-Za-z0-9.-]{0,99}$`;
const ISSUER_PATTERN = '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[^\\s?#]*)?$';
const LOGO_PATTERN =
  '^system/sso-logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(png|jpe?g|gif|webp)$';

export const LOGO = 'system/sso-logo-0b0c5f6e-1d0e-4a54-8f4e-9a3a6a9d2f10.png';

interface Preset {
  providerId: string;
  name: string;
  roleClaim: string;
  roleSync?: boolean;
  adminRoleValues?: string[];
  allowedRoleValues?: string[];
  allowSignUp?: boolean;
}

const commonProperties = (preset: Preset) => ({
  providerId: {
    type: 'string',
    pattern: '^[a-z0-9][a-z0-9-]{1,39}$',
    title: 'Provider ID',
    description: 'In the callback URL.',
    default: preset.providerId,
    'ui:immutable': true,
  },
  name: {
    type: 'string',
    minLength: 1,
    maxLength: 60,
    title: 'Display name',
    description: 'Label of the sign-in button.',
    default: preset.name,
  },
  enabled: { type: 'boolean', title: 'Enabled', default: true },
  clientId: { type: 'string', minLength: 1, maxLength: 255, title: 'Client ID' },
  clientSecret: {
    type: 'string',
    minLength: 1,
    maxLength: 2048,
    title: 'Client secret',
    'ui:widget': 'password',
  },
  scopes: {
    type: 'array',
    items: { type: 'string', pattern: '^[\\x21\\x23-\\x5b\\x5d-\\x7e]{1,100}$' },
    maxItems: 20,
    title: 'Scopes',
    default: ['openid', 'profile', 'email'],
  },
  pkce: { type: 'boolean', title: 'Use PKCE', default: true },
  allowSignUp: {
    type: 'boolean',
    title: 'Allow sign-up',
    default: preset.allowSignUp ?? false,
  },
  allowAccountLinking: {
    type: 'boolean',
    title: 'Allow account linking',
    default: false,
  },
  roleSync: {
    type: 'boolean',
    title: 'Sync roles',
    default: preset.roleSync ?? false,
  },
  roleClaim: {
    type: 'string',
    pattern: '^[A-Za-z0-9_:/.-]{1,100}$',
    title: 'Role claim',
    default: preset.roleClaim,
  },
  adminRoleValues: {
    type: 'array',
    items: { type: 'string', minLength: 1, maxLength: 200 },
    maxItems: 50,
    title: 'Admin values',
    default: preset.adminRoleValues ?? [],
  },
  allowedRoleValues: {
    type: 'array',
    items: { type: 'string', minLength: 1, maxLength: 200 },
    maxItems: 50,
    title: 'Required values',
    default: preset.allowedRoleValues ?? [],
  },
  logoPath: {
    type: 'string',
    pattern: LOGO_PATTERN,
    title: 'Logo',
    'ui:widget': 'logo',
  },
});

const roleSyncNeedsAdminValues = {
  if: { properties: { roleSync: { const: true } }, required: ['roleSync'] },
  then: {
    required: ['adminRoleValues'],
    properties: { adminRoleValues: { minItems: 1 } },
  },
};

const refuseIssuer = (pattern: string) => ({
  not: { properties: { issuerUrl: { pattern } }, required: ['issuerUrl'] },
});
const noMultiTenantMicrosoftIssuer = refuseIssuer(
  `^https://${anyCase('login.microsoftonline.com')}/(?:${[...MULTI_TENANT, CONSUMERS_GUID]
    .map(anyCase)
    .join('|')})(?:[/]|$)`,
);
const noGoogleIssuer = refuseIssuer(`^https://${anyCase('accounts.google.com')}(?:[/]|$)`);

const issuer = {
  issuerUrl: {
    type: 'string',
    format: 'uri',
    pattern: ISSUER_PATTERN,
    maxLength: 500,
    title: 'Issuer URL',
    'ui:placeholder': 'https://idp.example.com',
  },
};

const required = (endpoint: 'tenantId' | 'issuerUrl') => [
  'type',
  'providerId',
  'name',
  'clientId',
  'clientSecret',
  endpoint,
];

export const entra = {
  $id: 'entra',
  type: 'object',
  title: 'Microsoft Entra ID',
  description: 'Sign in with accounts of one Microsoft Entra ID directory.',
  icon: '/static/images/sso/entra.svg',
  properties: {
    type: { const: 'entra', title: 'Type' },
    ...commonProperties({
      providerId: 'entra',
      name: 'Microsoft',
      roleClaim: 'roles',
      roleSync: true,
      adminRoleValues: ['OASM.Admin'],
      allowedRoleValues: ['OASM.User'],
      allowSignUp: true,
    }),
    tenantId: {
      type: 'string',
      pattern: TENANT_PATTERN,
      title: 'Directory (tenant) ID',
    },
  },
  required: required('tenantId'),
  allOf: [roleSyncNeedsAdminValues],
  additionalProperties: false,
} as unknown as SsoTypeSchema;

export const google = {
  $id: 'google',
  type: 'object',
  title: 'Google',
  description: 'Sign in with Google accounts.',
  icon: '/static/images/sso/google.svg',
  properties: {
    type: { const: 'google', title: 'Type' },
    ...commonProperties({ providerId: 'google', name: 'Google', roleClaim: 'hd' }),
    ...issuer,
  },
  required: required('issuerUrl'),
  allOf: [
    roleSyncNeedsAdminValues,
    noMultiTenantMicrosoftIssuer,
    {
      if: { properties: { allowSignUp: { const: true } }, required: ['allowSignUp'] },
      then: {
        required: ['allowedRoleValues'],
        properties: { allowedRoleValues: { minItems: 1 } },
      },
    },
  ],
  additionalProperties: false,
} as unknown as SsoTypeSchema;

export const okta = {
  $id: 'okta',
  type: 'object',
  title: 'Okta',
  description: 'Sign in with an Okta organization (OpenID Connect).',
  icon: '/static/images/sso/okta.svg',
  properties: {
    type: { const: 'okta', title: 'Type' },
    ...commonProperties({ providerId: 'okta', name: 'Okta', roleClaim: 'groups' }),
    ...issuer,
  },
  required: required('issuerUrl'),
  allOf: [roleSyncNeedsAdminValues, noMultiTenantMicrosoftIssuer, noGoogleIssuer],
  additionalProperties: false,
} as unknown as SsoTypeSchema;

/** What `GET /admin/sso-providers/schemas` answers: `{ schema }` */
export const schemaUnion = {
  $id: 'https://oasm.io/schemas/sso-provider.json',
  oneOf: [entra, google, okta],
};
