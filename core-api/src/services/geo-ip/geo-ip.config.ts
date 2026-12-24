import { resolve } from 'node:path';

/** Where `task geoip:sync` and the Docker image put the databases. */
const DEFAULT_GEOIP_DIRECTORY = '.geoip';

/** `GEOIP_DB_DIR`, else `.geoip`; relative paths start at the working directory. */
export function resolveGeoIpDirectory(value: string | undefined): string {
  return resolve(process.cwd(), value?.trim() || DEFAULT_GEOIP_DIRECTORY);
}

/** Whole number in [min, max], else the fallback (unset, empty and garbage included). */
export function integerInRange(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw.trim())) return fallback;
  const value = Number(raw.trim());
  return value >= min && value <= max ? value : fallback;
}
