import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import {
  commonProperties,
  endpointProperties,
  noGoogleIssuer,
  noMultiTenantMicrosoftIssuer,
  roleSyncNeedsAdminValues,
  type SsoPreset,
  type SsoProviderSchema,
} from './sso-fields';

interface DefineSsoSchema {
  type: SsoProviderType;
  title: string;
  description: string;
  /** Entra names a directory (tenant); every other type an issuer URL */
  endpoint: 'tenant' | 'issuer';
  preset: SsoPreset;
  /** `if/then` clauses of this type, spread into `allOf` */
  rules?: Record<string, unknown>[];
}

/**
 * One provider type as a JSON Schema: the console renders its form from it,
 * the API validates against it, so both agree. Part of the union in
 * sso-provider.schema.ts.
 */
export function defineSsoSchema({
  type,
  title,
  description,
  endpoint,
  preset,
  rules = [],
}: DefineSsoSchema): SsoProviderSchema {
  // Form order: identity, then where the provider lives, then the rest
  const { providerId, name, ...rest } = commonProperties(preset);
  return {
    $id: type,
    type: 'object',
    title,
    isAvailable: true,
    icon: `/static/images/sso/${type}.svg`,
    description,
    properties: {
      type: { const: type, title: 'Type' },
      providerId,
      name,
      ...endpointProperties(
        endpoint,
        preset.issuerPlaceholder,
        preset.issuerDefault,
      ),
      ...rest,
    },
    required: [
      'type',
      'providerId',
      'name',
      'clientId',
      'clientSecret',
      endpoint === 'tenant' ? 'tenantId' : 'issuerUrl',
    ],
    allOf: [
      roleSyncNeedsAdminValues,
      // A generic issuer must not get around the guards of Entra and Google
      ...(endpoint === 'issuer' ? [noMultiTenantMicrosoftIssuer] : []),
      ...(type === SsoProviderType.GOOGLE ? [] : endpoint === 'issuer' ? [noGoogleIssuer] : []),
      ...rules,
    ],
    additionalProperties: false,
  };
}
