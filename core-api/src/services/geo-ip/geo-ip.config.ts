/** Defaults of the settings the geo-ip HTTP client reads. */
export const DEFAULT_GEO_IP_CLIENT_CONFIG = {
  /** IPs per `/bulk` request; the geo-ip service takes at most 100. */
  batchSize: 100,
  /** Per request, connection included. */
  timeoutMs: 5000,
} as const;

/** Whole number in [min, max], else the fallback (unset, empty and garbage included). */
export function integerInRange(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw.trim())) return fallback;
  const value = Number(raw.trim());
  return value >= min && value <= max ? value : fallback;
}

/** `GEOIP_BATCH_SIZE` (1-100) and `GEO_IP_TIMEOUT_MS` (500-60000); bad values use the defaults. */
export function readGeoIpClientConfig(env: Record<string, unknown>): {
  batchSize: number;
  timeoutMs: number;
} {
  return {
    batchSize: integerInRange(env.GEOIP_BATCH_SIZE, 1, 100, DEFAULT_GEO_IP_CLIENT_CONFIG.batchSize),
    timeoutMs: integerInRange(env.GEO_IP_TIMEOUT_MS, 500, 60_000, DEFAULT_GEO_IP_CLIENT_CONFIG.timeoutMs),
  };
}
