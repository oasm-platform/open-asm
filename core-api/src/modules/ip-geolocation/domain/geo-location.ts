/** Longest stored text per field; matches the column sizes of `ip_geolocations`. */
export const GEO_FIELD_LIMITS = {
  name: 100,
  organization: 200,
} as const;

/** Where an IP is and who runs its network. Every field may be unknown. */
export interface GeoLocation {
  /** ISO 3166-1 alpha-2, uppercase. */
  countryCode: string | null;
  countryName: string | null;
  /** Two-letter continent code. */
  continentCode: string | null;
  regionName: string | null;
  city: string | null;
  asn: number | null;
  asOrg: string | null;
  isp: string | null;
}

export const EMPTY_GEO_LOCATION: GeoLocation = Object.freeze({
  countryCode: null,
  countryName: null,
  continentCode: null,
  regionName: null,
  city: null,
  asn: null,
  asOrg: null,
  isp: null,
});

const TWO_LETTERS = /^[A-Z]{2}$/;

/** Uppercased two-letter code, or null when the value is not one. */
export function toCountryCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return TWO_LETTERS.test(code) ? code : null;
}

/** Uppercased two-letter continent code (`OC`, `EU`...), or null when the value is not one. */
export function toContinentCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return TWO_LETTERS.test(code) ? code : null;
}

/** Autonomous system numbers are 32 bit and never 0. */
export function toAsn(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 4_294_967_295
    ? value
    : null;
}

export function sameGeoLocation(a: GeoLocation, b: GeoLocation): boolean {
  return (
    a.countryCode === b.countryCode &&
    a.countryName === b.countryName &&
    a.continentCode === b.continentCode &&
    a.regionName === b.regionName &&
    a.city === b.city &&
    a.asn === b.asn &&
    a.asOrg === b.asOrg &&
    a.isp === b.isp
  );
}
