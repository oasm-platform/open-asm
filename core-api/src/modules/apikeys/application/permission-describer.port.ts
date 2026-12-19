/**
 * What the apikeys module needs to explain a permission key to a person: the
 * text of the key in the language of the request. The adapter lives in
 * infrastructure; apikeys knows only "key in, sentence out".
 */
export interface PermissionDescriber {
  /**
   * @returns one non-empty description per requested key, in `lang` when a
   * translation exists and in English otherwise. Never throws for a missing
   * translation.
   */
  describe(keys: string[], lang: string): Record<string, string>;
}
export const PERMISSION_DESCRIBER = Symbol('PERMISSION_DESCRIBER');
