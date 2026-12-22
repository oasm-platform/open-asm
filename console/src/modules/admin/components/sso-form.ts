import type { TFunction } from '@/lib/i18n-dictionary';
import type { SchemaProperty } from '@/pages/integrations/components/schema-field';
import type {
  CreateSsoProviderDto,
  SsoProviderResponseDto,
  SsoProviderType,
  UpdateSsoProviderDto,
} from '@/services/apis/gen/queries';
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';

/**
 * The single sign-on provider form is built from the JSON Schema of the
 * provider type (`GET /admin/sso-providers/schemas`), the same one the API
 * validates against. Everything that needs no React lives here: starting
 * values, the request bodies and the validation.
 */

/** One property of a provider type's schema */
export type SsoFieldSchema = SchemaProperty;

/** One entry of the `oneOf` of the schema union */
export interface SsoTypeSchema {
  $id: string;
  title?: string;
  description?: string;
  properties: Record<string, SsoFieldSchema>;
  required?: string[];
  [keyword: string]: unknown;
}

/** Values the form holds: text, switches and lists of text */
export type SsoFormValues = Record<string, unknown>;

/** The first problem of a field, as Ajv reports it */
export interface SsoFieldError {
  keyword: string;
  params: Record<string, unknown>;
  /** Ajv's own English text, the last resort when nothing is translated */
  message?: string;
}

export type SsoFormErrors = Record<string, SsoFieldError>;

/** The key of the `type` property: it picks the schema and is no form field */
const TYPE_KEY = 'type';

/** Stands in for the stored secret when an edit leaves the field empty */
const STORED_SECRET = 'stored-secret';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The provider types of the fetched schema union, in the API's order */
export function ssoTypeSchemas(schema: unknown): SsoTypeSchema[] {
  if (!isRecord(schema) || !Array.isArray(schema.oneOf)) return [];
  return schema.oneOf.filter(
    (item): item is SsoTypeSchema =>
      isRecord(item) && typeof item.$id === 'string' && isRecord(item.properties),
  );
}

/** Keys of the fields to render, in the schema's order */
export const ssoFieldKeys = (schema: SsoTypeSchema): string[] =>
  Object.keys(schema.properties).filter((key) => key !== TYPE_KEY);

const cloneValue = (value: unknown): unknown =>
  Array.isArray(value) ? [...value] : value;

function emptyValue(prop: SsoFieldSchema): unknown {
  if (prop.type === 'boolean') return false;
  if (prop.type === 'array') return [];
  return '';
}

/** What the form starts with for a new provider: the schema's `default`s */
export function initialValues(schema: SsoTypeSchema): SsoFormValues {
  return Object.fromEntries(
    ssoFieldKeys(schema).map((key) => {
      const prop = schema.properties[key];
      return [key, prop.default !== undefined ? cloneValue(prop.default) : emptyValue(prop)];
    }),
  );
}

/** The stored provider as form values; the secret is never returned, so it starts empty */
export function valuesFromProvider(
  schema: SsoTypeSchema,
  provider: SsoProviderResponseDto,
): SsoFormValues {
  const stored: Record<string, unknown> = provider;
  return Object.fromEntries(
    ssoFieldKeys(schema).map((key) => {
      const prop = schema.properties[key];
      const value = stored[key];
      if (prop.type === 'boolean') {
        return [key, typeof value === 'boolean' ? value : false];
      }
      if (prop.type === 'array') {
        return [key, Array.isArray(value) ? [...value] : []];
      }
      return [key, typeof value === 'string' ? value : ''];
    }),
  );
}

/**
 * Values after the admin picks another provider type. A new provider takes
 * the type's `default`s, except for fields the admin already changed; an
 * edited one keeps everything and only gains the fields it did not have.
 */
export function reseedValues(
  next: SsoTypeSchema,
  current: SsoFormValues,
  options: { editing: boolean; touched: ReadonlySet<string> },
): SsoFormValues {
  return Object.fromEntries(
    ssoFieldKeys(next).map((key) => {
      const prop = next.properties[key];
      const keep =
        key in current &&
        (options.editing || options.touched.has(key) || prop.default === undefined);
      if (keep) return [key, current[key]];
      return [
        key,
        prop.default !== undefined ? cloneValue(prop.default) : emptyValue(prop),
      ];
    }),
  );
}

/** A value ready to send, or `undefined` for one that is left out */
function normalizeValue(prop: SsoFieldSchema, value: unknown): unknown {
  if (prop.type === 'boolean') return value === true;
  if (prop.type === 'array') {
    const items = Array.isArray(value) ? value : [];
    return [
      ...new Set(
        items
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean),
      ),
    ];
  }
  const text = typeof value === 'string' ? value.trim() : '';
  return text === '' ? undefined : text;
}

/**
 * Texts an edit may clear with `null` (the API also takes it for the two role
 * lists, which are always sent). It refuses `null` anywhere else, so any other
 * emptied text is left out and keeps its stored value.
 */
const CLEARABLE_KEYS = ['logoPath'];

/**
 * The `config` of a request. A blank text is left out, never sent as '': the
 * schema's patterns would refuse it. An edit sends `null` for a logo the admin
 * removed (it clears the stored value) and leaves out an empty secret (it
 * keeps the stored one).
 */
export function buildSsoConfig(
  schema: SsoTypeSchema,
  values: SsoFormValues,
  existing?: SsoProviderResponseDto,
): Record<string, unknown> {
  const stored: Record<string, unknown> = existing ?? {};
  const config: Record<string, unknown> = {};
  for (const key of ssoFieldKeys(schema)) {
    const value = normalizeValue(schema.properties[key], values[key]);
    if (value !== undefined) {
      config[key] = value;
    } else if (existing && CLEARABLE_KEYS.includes(key)) {
      const was = stored[key];
      if (typeof was === 'string' && was !== '') config[key] = null;
    }
  }
  return config;
}

export function buildCreateRequest(
  schema: SsoTypeSchema,
  values: SsoFormValues,
): CreateSsoProviderDto {
  return {
    type: schema.$id as SsoProviderType,
    config: buildSsoConfig(schema, values),
  };
}

export function buildUpdateRequest(
  schema: SsoTypeSchema,
  values: SsoFormValues,
  existing: SsoProviderResponseDto,
): UpdateSsoProviderDto {
  return {
    type: schema.$id as SsoProviderType,
    config: buildSsoConfig(schema, values, existing),
  };
}

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);

const validators = new Map<string, ValidateFunction>();

/** Compiled once per schema; the `$id` is dropped so a refetched copy can compile again */
function validatorFor(schema: SsoTypeSchema): ValidateFunction {
  const { $id, ...body } = schema;
  const cacheKey = `${$id}:${JSON.stringify(body)}`;
  let validate = validators.get(cacheKey);
  if (!validate) {
    validate = ajv.compile(body);
    validators.set(cacheKey, validate);
  }
  return validate;
}

const step = (node: unknown, key: string): unknown =>
  Array.isArray(node) ? node[Number(key)] : isRecord(node) ? node[key] : undefined;

/**
 * A `not` clause fails on the object, with nothing naming the field. Its
 * body does: it is the property it refuses a value of.
 */
function refusedField(schema: object, error: ErrorObject): string {
  const clause = error.schemaPath
    .replace(/^#\//, '')
    .split('/')
    .reduce<unknown>(step, schema);
  return isRecord(clause) && isRecord(clause.properties)
    ? (Object.keys(clause.properties)[0] ?? '')
    : '';
}

function fieldOf(schema: object, error: ErrorObject): string {
  if (error.keyword === 'not') return refusedField(schema, error);
  if (error.keyword === 'required') {
    return String((error.params as { missingProperty: string }).missingProperty);
  }
  if (error.keyword === 'additionalProperties') {
    return String((error.params as { additionalProperty: string }).additionalProperty);
  }
  return error.instancePath.split('/')[1] ?? '';
}

/**
 * Checks the values against the type's schema. An edit may leave the secret
 * empty (the stored one stays), so it passes a stand-in for it.
 */
export function validateSsoValues(
  schema: SsoTypeSchema,
  values: SsoFormValues,
  options: { editing: boolean },
): SsoFormErrors {
  const config = buildSsoConfig(schema, values);
  if (options.editing && config.clientSecret === undefined) {
    config.clientSecret = STORED_SECRET;
  }
  const validate = validatorFor(schema);
  if (validate({ ...config, [TYPE_KEY]: schema.$id })) return {};

  const errors: SsoFormErrors = {};
  for (const error of validate.errors ?? []) {
    // The `if` of an if/then rule only says its `then` failed, which is
    // reported on its own
    if (error.keyword === 'if') continue;
    const field = fieldOf(schema, error);
    errors[field] ??= {
      keyword: error.keyword,
      params: error.params as Record<string, unknown>,
      message: error.message,
    };
  }
  return errors;
}

/** The first of `keys` the dictionary knows, or `undefined` */
function translated(t: TFunction, keys: string[], vars?: Record<string, number | string>) {
  for (const key of keys) {
    const text = t(key, vars);
    if (text !== key) return text;
  }
  return undefined;
}

/**
 * A field's error in the current language: `admin.sso.error.<keyword>.<field>`
 * wins over `admin.sso.error.<keyword>`. Ajv's English text only shows for a
 * keyword nobody wrote a message for.
 */
export function ssoErrorMessage(
  t: TFunction,
  field: string,
  error: SsoFieldError,
): string {
  const limit = error.params.limit;
  // A text of at least one character is the same as a required one
  const keyword =
    error.keyword === 'minLength' && limit === 1 ? 'required' : error.keyword;
  const vars =
    typeof limit === 'number' ? { min: limit, max: limit } : undefined;
  return (
    translated(
      t,
      [`admin.sso.error.${keyword}.${field}`, `admin.sso.error.${keyword}`],
      vars,
    ) ??
    error.message ??
    t('admin.sso.error.invalid')
  );
}
