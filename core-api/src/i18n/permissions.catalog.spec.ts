import * as fs from 'fs';
import * as path from 'path';

/**
 * Drift guard between the permission catalog and the `permissions` i18n
 * namespace: `GET api-keys/grantable-scopes` describes every scope from it,
 * so a catalog key without a text in some language would silently fall back
 * to English, and a text for a removed key is dead weight.
 */

const I18N_DIR = __dirname;
const CATALOG_PATH = path.join(
  I18N_DIR,
  '..',
  'modules',
  'workspaces',
  'permission-catalog.json',
);

interface CatalogResource {
  resource: string;
  actions: { action: string; description: string }[];
}

const catalog = JSON.parse(
  fs.readFileSync(CATALOG_PATH, 'utf8'),
) as CatalogResource[];

const catalogDescriptions = new Map(
  catalog.flatMap(({ resource, actions }) =>
    actions.map(
      ({ action, description }) =>
        [`${resource}.${action}`, description] as const,
    ),
  ),
);

const LANGS = fs
  .readdirSync(I18N_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const readPermissions = (lang: string): Record<string, string> =>
  JSON.parse(
    fs.readFileSync(path.join(I18N_DIR, lang, 'permissions.json'), 'utf8'),
  ) as Record<string, string>;

describe('permissions i18n namespace', () => {
  it('covers all eight shipped languages', () => {
    expect([...LANGS].sort()).toEqual(
      ['en', 'es', 'it', 'ja', 'ko', 'ru', 'vi', 'zh'].sort(),
    );
  });

  it('has the English text of the catalog, key for key', () => {
    expect(readPermissions('en')).toEqual(
      Object.fromEntries(catalogDescriptions),
    );
  });

  it.each(LANGS)(
    '%s has a non-empty text for every catalog key and none for a key the catalog lacks',
    (lang) => {
      const texts = readPermissions(lang);

      expect(Object.keys(texts).sort()).toEqual(
        [...catalogDescriptions.keys()].sort(),
      );
      for (const [key, text] of Object.entries(texts)) {
        expect(typeof text).toBe('string');
        expect(text.trim().length).toBeGreaterThan(0);
        expect(key).toMatch(/^[a-z]+\.[a-z]+$/);
      }
    },
  );

  it.each(LANGS.filter((lang) => lang !== 'en'))(
    '%s is translated, not a copy of the English text',
    (lang) => {
      const english = readPermissions('en');
      const texts = readPermissions(lang);

      for (const key of Object.keys(english)) {
        expect(texts[key]).not.toBe(english[key]);
      }
    },
  );
});
