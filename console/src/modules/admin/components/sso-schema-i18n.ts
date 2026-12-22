import type { TFunction } from '@/lib/i18n-dictionary';
import type { SsoTypeSchema } from './sso-form';

/**
 * The provider schemas arrive from the API in English. Their texts have keys
 * under `admin.sso.schema.*`: a key of the provider type wins over the shared
 * one of the field, and a text without a key (a newer backend) keeps the
 * schema's own.
 */
function pick(t: TFunction, keys: string[], fallback?: string) {
  if (fallback === undefined) return undefined;
  for (const key of keys) {
    const text = t(key);
    if (text !== key) return text;
  }
  return fallback;
}

/** Name of a provider type, e.g. in a badge or a dropdown */
export const ssoTypeTitle = (t: TFunction, schema: SsoTypeSchema) =>
  pick(t, [`admin.sso.schema.${schema.$id}.title`], schema.title ?? schema.$id)!;

/** Copy of a provider type's schema with its texts in the current language */
export function localizeSsoSchema(t: TFunction, schema: SsoTypeSchema): SsoTypeSchema {
  const type = schema.$id;
  const text = (key: string, attr: 'title' | 'description', fallback?: string) =>
    pick(
      t,
      [`admin.sso.schema.${type}.${key}.${attr}`, `admin.sso.schema.field.${key}.${attr}`],
      fallback,
    );

  return {
    ...schema,
    title: pick(t, [`admin.sso.schema.${type}.title`], schema.title),
    description: pick(t, [`admin.sso.schema.${type}.description`], schema.description),
    properties: Object.fromEntries(
      Object.entries(schema.properties).map(([key, prop]) => [
        key,
        {
          ...prop,
          title: text(key, 'title', prop.title),
          description: text(key, 'description', prop.description),
        },
      ]),
    ),
  };
}
