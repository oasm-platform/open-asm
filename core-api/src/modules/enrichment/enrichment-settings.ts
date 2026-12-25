import { EnrichmentTarget } from '@/common/enums/enum';
import type { EnrichmentProvider } from './enrichment.types';

/**
 * Where enrichment keeps its settings in `system_configs.settings`:
 * - `enrichment.<target>`: `{ enabled, cacheHours, providers: [{ id, enabled }] }`,
 *   providers in priority order
 * - `enrichmentCredentials.<providerId>`: the provider's API key or token,
 *   encrypted with the KEK (`null` once removed)
 *
 * Two sections so each target and each credential is saved on its own: the
 * settings update merges one level deep.
 */
export const ENRICHMENT_SECTION = 'enrichment';
export const ENRICHMENT_CREDENTIALS_SECTION = 'enrichmentCredentials';
/** The section the first CVE-only release used; read while the new one is missing. */
export const LEGACY_CVE_SECTION = 'cveEnrichment';
/** Credential fields of {@link LEGACY_CVE_SECTION}, by provider id */
const LEGACY_CREDENTIALS: Record<string, string> = {
  nvd: 'nvdApiKey',
  github_advisory: 'githubToken',
};

export const DEFAULT_CACHE_HOURS = 24;
export const MAX_CACHE_HOURS = 720;

export interface ProviderSetting {
  id: string;
  enabled: boolean;
}

/** One target's settings with defaults filled in. */
export interface TargetSettings {
  enabled: boolean;
  cacheHours: number;
  /** Every provider of the target exactly once, highest priority first */
  providers: ProviderSetting[];
}

type Sections = Record<string, Record<string, unknown> | undefined>;

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The stored list in its saved order, without unknown or repeated ids, and
 * with every provider it misses appended in its default state. That way a
 * provider added in a later release shows up without a migration.
 */
export function resolveProviders(
  stored: unknown,
  providers: readonly EnrichmentProvider[],
): ProviderSetting[] {
  const known = new Set(providers.map((provider) => provider.id));
  const seen = new Set<string>();
  const result: ProviderSetting[] = [];
  for (const item of Array.isArray(stored) ? stored : []) {
    const id = asObject(item)?.id;
    if (typeof id !== 'string' || !known.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, enabled: asObject(item)?.enabled === true });
  }
  for (const provider of providers) {
    if (!seen.has(provider.id)) {
      result.push({ id: provider.id, enabled: provider.defaultEnabled });
    }
  }
  return result;
}

/** A target's stored settings, falling back to the CVE-only section for CVE. */
function storedTarget(
  settings: Sections,
  target: EnrichmentTarget,
): Record<string, unknown> | undefined {
  const current = asObject(settings[ENRICHMENT_SECTION]?.[target]);
  if (current) return current;
  if (target !== EnrichmentTarget.CVE) return undefined;
  const legacy = settings[LEGACY_CVE_SECTION];
  return legacy && { ...legacy, providers: legacy.sources };
}

/** One target's settings (as stored, maybe partial) with defaults filled in. */
export function resolveTargetSettings(
  settings: Sections,
  target: EnrichmentTarget,
  providers: readonly EnrichmentProvider[],
): TargetSettings {
  const stored = storedTarget(settings, target);
  const hours = Number(stored?.cacheHours);
  return {
    enabled: stored?.enabled === true,
    cacheHours:
      Number.isInteger(hours) && hours >= 1 && hours <= MAX_CACHE_HOURS
        ? hours
        : DEFAULT_CACHE_HOURS,
    providers: resolveProviders(stored?.providers, providers),
  };
}

/** The provider's saved credential, still encrypted. */
export function storedCredential(
  settings: Sections,
  providerId: string,
): string | undefined {
  const credentials = settings[ENRICHMENT_CREDENTIALS_SECTION];
  if (credentials && providerId in credentials) {
    const value = credentials[providerId];
    // null: removed, also when the legacy section still has one
    return typeof value === 'string' && value ? value : undefined;
  }
  const legacyField = LEGACY_CREDENTIALS[providerId];
  const legacy = legacyField && settings[LEGACY_CVE_SECTION]?.[legacyField];
  return typeof legacy === 'string' && legacy ? legacy : undefined;
}
