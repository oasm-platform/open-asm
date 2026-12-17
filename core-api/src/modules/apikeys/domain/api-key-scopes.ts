import { API_KEY_FORBIDDEN_SCOPES } from '../../../common/constants/app.constants';
import { InvalidInputError } from '../../../common/errors/domain.errors';
import { firstMissingPermission } from '../../../common/utils/permission-keys.util';

export type ApiKeyPreset = 'read' | 'write';

/**
 * How a key is shown in the console. The preset a key was issued with is not
 * stored, so this is an inference from its scopes, never a stored fact.
 */
export type ApiKeyPermissionType = 'all' | 'read' | 'custom';

/** Sorted, deduped, with `x.read` dropped where `x.write` is present (write implies read). */
function normalise(keys: readonly string[]): string[] {
  const unique = new Set(keys);
  return [...unique]
    .filter(
      (key) =>
        !(
          key.endsWith('.read') &&
          unique.has(`${key.slice(0, -'.read'.length)}.write`)
        ),
    )
    .sort();
}

/**
 * Keys the `write` preset leaves out although they are grantable: they are
 * broad enough that a user should pick them on purpose (custom scopes).
 */
const WRITE_PRESET_EXCLUDED: readonly string[] = ['workspace.write'];

function isGrantable(key: string): boolean {
  return !API_KEY_FORBIDDEN_SCOPES.includes(key);
}

/**
 * The permission keys an API key was granted, fixed at issue time. Always
 * non-empty, inside the workspace permission catalog, and free of the keys an
 * API key may never hold. What the key can use later is `effectivePermissions`.
 */
export class ApiKeyScopes {
  private constructor(private readonly keys: readonly string[]) {}

  /** Validated construction from client-chosen keys. */
  static of(
    keys: readonly string[],
    validCatalogKeys: readonly string[],
  ): ApiKeyScopes {
    for (const key of keys) {
      if (!isGrantable(key)) {
        throw new InvalidInputError(`API key scope not allowed: ${key}`);
      }
      if (!validCatalogKeys.includes(key)) {
        throw new InvalidInputError(`Unknown API key scope: ${key}`);
      }
    }
    return ApiKeyScopes.nonEmpty(normalise(keys));
  }

  /**
   * Expands a preset against what the owner holds now: `read` is a `.read`
   * for every catalog key the owner holds (a held `x.write` counts), `write`
   * is every catalog key the owner holds except `workspace.write`. Forbidden
   * keys are always left out.
   */
  static fromPreset(
    preset: ApiKeyPreset,
    ownerKeys: readonly string[],
    validCatalogKeys: readonly string[],
  ): ApiKeyScopes {
    if (preset !== 'read' && preset !== 'write') {
      throw new InvalidInputError(`Unknown API key preset: ${String(preset)}`);
    }
    const keys = ApiKeyScopes.grantableFor(ownerKeys, validCatalogKeys).filter(
      (key) =>
        preset === 'write'
          ? !WRITE_PRESET_EXCLUDED.includes(key)
          : key.endsWith('.read'),
    );
    return ApiKeyScopes.nonEmpty(normalise(keys));
  }

  /**
   * The catalog keys an owner holding `ownerKeys` may put on a key: held by
   * the owner now and not forbidden for API keys. Catalog order.
   */
  static grantableFor(
    ownerKeys: readonly string[],
    validCatalogKeys: readonly string[],
  ): string[] {
    return validCatalogKeys.filter(
      (key) =>
        isGrantable(key) && firstMissingPermission(ownerKeys, [key]) === null,
    );
  }

  /**
   * What a preset would grant an owner holding `ownerKeys` right now. Empty,
   * not an error, when the owner holds nothing the preset may grant or the
   * preset is unknown (both are domain refusals); any other failure is thrown.
   */
  static presetFor(
    preset: ApiKeyPreset,
    ownerKeys: readonly string[],
    validCatalogKeys: readonly string[],
  ): string[] {
    try {
      return ApiKeyScopes.fromPreset(preset, ownerKeys, validCatalogKeys).toArray();
    } catch (error) {
      if (error instanceof InvalidInputError) return [];
      throw error;
    }
  }

  /**
   * What the `write` preset (shown as "All") would grant an owner holding
   * `ownerKeys` right now. Empty, not an error, when the owner holds nothing
   * grantable.
   */
  static writePresetFor(
    ownerKeys: readonly string[],
    validCatalogKeys: readonly string[],
  ): string[] {
    return ApiKeyScopes.presetFor('write', ownerKeys, validCatalogKeys);
  }

  /**
   * Infers the preset a key looks like; the real choice is not stored.
   * - `read`: scopes are non-empty and every one ends with `.read`.
   * - `all`: at least one `.write` scope and the scopes include everything in
   *   `writePresetScopes` (see `writePresetFor`); never when that is empty.
   * - `custom`: anything else, including no scopes.
   * Inexact on purpose: a custom key of read scopes only shows as `read`, and
   * an `all` key turns `custom` once its owner gains a permission, because a
   * key never gains scopes.
   */
  static classify(
    scopes: readonly string[],
    writePresetScopes: readonly string[],
  ): ApiKeyPermissionType {
    if (scopes.length > 0 && scopes.every((scope) => scope.endsWith('.read'))) {
      return 'read';
    }
    const held = new Set(scopes);
    if (
      writePresetScopes.length > 0 &&
      scopes.some((scope) => scope.endsWith('.write')) &&
      writePresetScopes.every((scope) => held.has(scope))
    ) {
      return 'all';
    }
    return 'custom';
  }

  /**
   * Rebuilds stored scopes. No catalog check: the catalog may have moved since
   * the key was issued. Scopes that are forbidden now are dropped, so a key
   * issued before the list grew loses them on its next use (the result may be
   * empty; such a key authenticates but reaches nothing).
   */
  static restore(keys: readonly string[]): ApiKeyScopes {
    return new ApiKeyScopes(normalise(keys.filter(isGrantable)));
  }

  private static nonEmpty(keys: string[]): ApiKeyScopes {
    if (keys.length === 0) {
      throw new InvalidInputError('At least one scope is required');
    }
    return new ApiKeyScopes(keys);
  }

  /** A key cannot be granted a permission its issuer does not hold. */
  assertGrantableBy(ownerKeys: readonly string[]): void {
    const missing = this.keys.filter(
      (key) => firstMissingPermission(ownerKeys, [key]) !== null,
    );
    if (missing.length > 0) {
      throw new InvalidInputError(
        `API key scopes exceed your permissions. Missing: ${missing.join(', ')}`,
      );
    }
  }

  toArray(): string[] {
    return [...this.keys];
  }
}
