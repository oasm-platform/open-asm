import { readdirSync } from 'fs';

/**
 * The languages the API ships: the sub-folders of the i18n directory, sorted.
 * An unreadable directory yields none, so callers fall back to English.
 */
export function shippedLanguages(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
