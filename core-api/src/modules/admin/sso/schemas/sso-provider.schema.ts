import type { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import Ajv from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { entraSchema } from './entra.schema';
import { googleSchema } from './google.schema';
import { keycloakSchema } from './keycloak.schema';
import { oidcSchema } from './oidc.schema';
import { oktaSchema } from './okta.schema';
import type { SsoProviderSchema } from './sso-fields';

/**
 * JSON Schema (Draft 2020-12) of every single sign-on provider type, a union
 * discriminated by `type`. The console renders its form from this and the API
 * validates against it.
 *
 * To add a type: add it to `SsoProviderType` (a database enum, so a
 * migration), create `<type>.schema.ts` with `defineSsoSchema`, list it here
 * and add its logo at `public/images/sso/<type>.svg`. The spec fails while a
 * type has no schema.
 */
export const ssoProviderSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://oasm.io/schemas/sso-provider.json',
  title: 'SSO Provider',
  description: 'Discriminated union of all supported single sign-on provider types.',
  oneOf: [entraSchema, googleSchema, oktaSchema, keycloakSchema, oidcSchema] as SsoProviderSchema[],
} as const;

const schemaByType = new Map<SsoProviderType, SsoProviderSchema>(
  ssoProviderSchema.oneOf.map((schema) => [schema.$id, schema]),
);

export function ssoSchemaFor(type: SsoProviderType): SsoProviderSchema {
  const schema = schemaByType.get(type);
  if (!schema) throw new Error(`No SSO schema for provider type "${type}"`);
  return schema;
}

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);

const validators = new Map(
  [...schemaByType].map(([type, schema]) => [type, ajv.compile(schema)]),
);

export interface SsoValidationResult {
  valid: boolean;
  errors: string[];
}

/** Validates a config (the `type` inside it picks the schema) */
export function validateSsoConfig(
  config: Record<string, unknown>,
): SsoValidationResult {
  const validate = validators.get(config.type as SsoProviderType);
  if (!validate) {
    return { valid: false, errors: ['type: must be a supported provider type'] };
  }
  if (validate(config)) return { valid: true, errors: [] };
  return {
    valid: false,
    errors: (validate.errors ?? []).map((error) => {
      const path = error.instancePath ? `${error.instancePath.slice(1)}: ` : '';
      const missing =
        error.keyword === 'required'
          ? `${(error.params as { missingProperty: string }).missingProperty}: is required`
          : (error.message ?? 'is invalid');
      return `${path}${missing}`;
    }),
  };
}
