import { integerInRange } from '@/services/geo-ip/geo-ip.config';

export interface GeoIpConfig {
  /** `GEOIP_ENRICHMENT_ENABLED`: master switch of the enrichment (queue and crons). */
  enabled: boolean;
  /** `GEOIP_REFRESH_DAYS` (1-365). */
  refreshDays: number;
  /** `GEOIP_REFRESH_JITTER_HOURS` (0-168, below the refresh period). */
  jitterHours: number;
  /** `GEOIP_BATCH_SIZE` (1-100). */
  batchSize: number;
  /** `GEOIP_MAX_LOOKUPS_PER_RUN` (100-100000). */
  maxLookupsPerRun: number;
}

export const DEFAULT_GEOIP_CONFIG: GeoIpConfig = {
  enabled: true,
  refreshDays: 15,
  jitterHours: 24,
  batchSize: 100,
  maxLookupsPerRun: 5000,
};

/** The environment variables `readGeoIpConfig` reads. */
export const GEOIP_ENV_KEYS = [
  'GEOIP_ENRICHMENT_ENABLED',
  'GEOIP_REFRESH_DAYS',
  'GEOIP_REFRESH_JITTER_HOURS',
  'GEOIP_BATCH_SIZE',
  'GEOIP_MAX_LOOKUPS_PER_RUN',
] as const;

/**
 * Reads the five enrichment variables. A value that is not a whole number in
 * range falls back to its default, like `retentionDays` does; the same bounds
 * are checked at boot by `env.schema.ts`.
 */
export function readGeoIpConfig(env: Record<string, unknown>): GeoIpConfig {
  const refreshDays = integerInRange(env.GEOIP_REFRESH_DAYS, 1, 365, DEFAULT_GEOIP_CONFIG.refreshDays);
  const jitterHours = integerInRange(
    env.GEOIP_REFRESH_JITTER_HOURS,
    0,
    168,
    DEFAULT_GEOIP_CONFIG.jitterHours,
  );
  return {
    enabled: env.GEOIP_ENRICHMENT_ENABLED !== 'false',
    refreshDays,
    // A jitter as long as the period would allow an immediate refresh
    jitterHours: Math.min(jitterHours, refreshDays * 24 - 1),
    batchSize: integerInRange(env.GEOIP_BATCH_SIZE, 1, 100, DEFAULT_GEOIP_CONFIG.batchSize),
    maxLookupsPerRun: integerInRange(
      env.GEOIP_MAX_LOOKUPS_PER_RUN,
      100,
      100_000,
      DEFAULT_GEOIP_CONFIG.maxLookupsPerRun,
    ),
  };
}
