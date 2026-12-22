import type { SsoProviderType } from '@/modules/auth/sso/sso-registry';

export const PROVIDER_ID_PATTERN = '^[a-z0-9][a-z0-9-]{1,39}$';
const SCOPE_PATTERN = '^[\\x21\\x23-\\x5b\\x5d-\\x7e]{1,100}$';
const CLAIM_PATH_PATTERN = '^[A-Za-z0-9_:/.-]{1,100}$';
/**
 * Raster images only: the `system` bucket is public and its objects open on
 * the console's own origin, where an svg would run its script.
 */
export const LOGO_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp'];
/** Bucket `system`, key made by `StorageService.generateObjectKey` with prefix `sso-logo` */
export const LOGO_PATH_PATTERN =
  '^system/sso-logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(png|jpe?g|gif|webp)$';

/** Entra endpoints that accept accounts from any tenant */
export const MULTI_TENANT_IDS = ['common', 'organizations', 'consumers'] as const;

/** `word` matched in any letter case, since JSON Schema patterns have no flags */
const anyCase = (word: string) =>
  [...word]
    .map((c) =>
      /[a-z]/i.test(c)
        ? `[${c.toLowerCase()}${c.toUpperCase()}]`
        : c === '.'
          ? '\\.'
          : c,
    )
    .join('');

/** The tenant id of the "consumers" endpoint, which lets personal Microsoft accounts in */
const CONSUMERS_TENANT_GUID = '9188040d-6c67-4c5b-b112-36a304b66dad';

const TENANT_ID_PATTERN = `^(?!(?:${[...MULTI_TENANT_IDS, CONSUMERS_TENANT_GUID].map(anyCase).join('|')})$)[A-Za-z0-9][A-Za-z0-9.-]{0,99}$`;
/** https, a host (no userinfo), an optional port and path; no query or fragment */
const ISSUER_URL_PATTERN = '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[^\\s?#]*)?$';

/** Where a form field goes: the console renders the schema, it holds no per-type markup */
export interface SsoFieldMeta {
  [key: string]: unknown;
}

export type SsoSchemaProperties = Record<string, SsoFieldMeta>;

export interface SsoProviderSchema {
  $id: SsoProviderType;
  type: 'object';
  title: string;
  isAvailable: boolean;
  icon: string;
  description: string;
  properties: SsoSchemaProperties & { type: SsoFieldMeta; clientSecret: SsoFieldMeta };
  required: string[];
  allOf: Record<string, unknown>[];
  additionalProperties: false;
}

/**
 * Starting values of one provider type. `default` in the schema is what the
 * console's form starts with; a request that leaves a field out gets the
 * safe server value instead (sign-up off, no role sync), so nothing is
 * opened up by a field nobody set.
 */
export interface SsoPreset {
  name: string;
  providerId: string;
  roleClaim: string;
  roleSync?: boolean;
  adminRoleValues?: string[];
  allowedRoleValues?: string[];
  allowSignUp?: boolean;
  issuerPlaceholder?: string;
  /** A fixed issuer the form starts with (Google has only one) */
  issuerDefault?: string;
}

export function endpointProperties(
  endpoint: 'tenant' | 'issuer',
  issuerPlaceholder?: string,
  issuerDefault?: string,
): SsoSchemaProperties {
  if (endpoint === 'tenant') {
    return {
      tenantId: {
        type: 'string',
        pattern: TENANT_ID_PATTERN,
        title: 'Directory (tenant) ID',
        description:
          'Your own tenant ID or primary domain. common, organizations and consumers let any Microsoft account sign in, so they are refused.',
      },
    };
  }
  return {
    issuerUrl: {
      type: 'string',
      format: 'uri',
      pattern: ISSUER_URL_PATTERN,
      maxLength: 500,
      title: 'Issuer URL',
      description:
        'The OpenID Connect issuer. Its discovery document is read from <issuer>/.well-known/openid-configuration. No query or fragment.',
      ...(issuerPlaceholder && { 'ui:placeholder': issuerPlaceholder }),
      ...(issuerDefault && { default: issuerDefault }),
    },
  };
}

/** Fields every provider type has, with `preset` as the form's starting values */
export function commonProperties(
  preset: SsoPreset,
): SsoSchemaProperties & { clientSecret: SsoFieldMeta } {
  return {
    providerId: {
      type: 'string',
      pattern: PROVIDER_ID_PATTERN,
      title: 'Provider ID',
      description:
        'In the callback URL (/api/auth/oauth2/callback/<provider ID>): lowercase letters, digits and dashes. It cannot be changed later.',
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
    enabled: {
      type: 'boolean',
      title: 'Enabled',
      description: 'Offer the provider on the sign-in page.',
      default: true,
    },
    clientId: {
      type: 'string',
      minLength: 1,
      maxLength: 255,
      title: 'Client ID',
      description: 'OAuth client (application) ID.',
    },
    clientSecret: {
      type: 'string',
      minLength: 1,
      maxLength: 2048,
      title: 'Client secret',
      description: 'Write-only. Leave empty when editing to keep the stored secret.',
      'ui:widget': 'password',
    },
    scopes: {
      type: 'array',
      items: { type: 'string', pattern: SCOPE_PATTERN },
      maxItems: 20,
      title: 'Scopes',
      description: 'openid is always requested.',
      default: ['openid', 'profile', 'email'],
    },
    pkce: {
      type: 'boolean',
      title: 'Use PKCE',
      description:
        'Protects the authorization code if it is intercepted. Turn off only for a provider that does not support it.',
      default: true,
    },
    allowSignUp: {
      type: 'boolean',
      title: 'Allow sign-up',
      description:
        'Create an active account for a person signing in for the first time. Separate from the public sign-up setting and its approval queue.',
      default: preset.allowSignUp ?? false,
    },
    allowAccountLinking: {
      type: 'boolean',
      title: 'Allow account linking',
      description:
        'Attach a sign-in to an existing account with the same email address. Only turn on when the provider guarantees the address belongs to the person.',
      default: false,
    },
    roleSync: {
      type: 'boolean',
      title: 'Sync roles',
      description: 'Set the platform role (admin or user) from the role claim at every sign-in.',
      default: preset.roleSync ?? false,
    },
    roleClaim: {
      type: 'string',
      pattern: CLAIM_PATH_PATTERN,
      title: 'Role claim',
      description: 'Claim holding roles or groups. A dotted path reads nested claims (realm_access.roles).',
      default: preset.roleClaim,
    },
    adminRoleValues: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 200 },
      maxItems: 50,
      title: 'Admin values',
      description: 'Values of the role claim that make a user an admin. Everyone else is a user.',
      default: preset.adminRoleValues ?? [],
    },
    allowedRoleValues: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 200 },
      maxItems: 50,
      title: 'Required values',
      description:
        'When not empty, only people with one of these values (or an admin value) in the role claim may sign in. Works with or without role sync.',
      default: preset.allowedRoleValues ?? [],
    },
    logoPath: {
      type: 'string',
      pattern: LOGO_PATH_PATTERN,
      title: 'Logo',
      description: 'Shown on the sign-in button. Falls back to the provider type’s own logo.',
      'ui:widget': 'logo',
    },
  };
}

/** `issuerUrl` must not match `pattern` (a clause for `allOf`) */
const refuseIssuer = (pattern: string) => ({
  not: {
    properties: { issuerUrl: { pattern } },
    required: ['issuerUrl'],
  },
});

/**
 * Microsoft's multi-tenant issuers let any Microsoft account in, the guard
 * Entra's own tenant field has. Behind another type they would get around it.
 */
export const noMultiTenantMicrosoftIssuer = refuseIssuer(
  `^https://${anyCase('login.microsoftonline.com')}/(?:${[
    ...MULTI_TENANT_IDS,
    CONSUMERS_TENANT_GUID,
  ]
    .map(anyCase)
    .join('|')})(?:[/]|$)`,
);

/**
 * Google's issuer serves every Google account, so only the Google type, whose
 * sign-up needs a Workspace domain, may use it.
 */
export const noGoogleIssuer = refuseIssuer(
  `^https://${anyCase('accounts.google.com')}(?:[/]|$)`,
);

/** Role sync with nobody to make an admin would turn every admin into a user */
export const roleSyncNeedsAdminValues = {
  if: { properties: { roleSync: { const: true } }, required: ['roleSync'] },
  then: {
    required: ['adminRoleValues'],
    properties: { adminRoleValues: { minItems: 1 } },
  },
};
