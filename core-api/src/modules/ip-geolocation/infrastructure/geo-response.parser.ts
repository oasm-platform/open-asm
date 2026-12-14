import { z } from 'zod';
import { GEO_FIELD_LIMITS, type GeoLocation, toAsn, toContinentCode, toCountryCode } from '../domain/geo-location';
import { normalizeIp } from '../domain/ip-classification';
import type { GeoLookupResult } from '../domain/ports';

const NOT_FOUND_ERROR = 'IP not found';

const text = z.string().nullish();

/**
 * One element of the geo-ip `/bulk` answer (ip-api.com style). The service is
 * not trusted: every field is optional and only strings are accepted; extra
 * fields (coordinates, timezone...) are ignored.
 */
const entrySchema = z
  .object({
    query: text,
    status: text,
    error: text,
    country: text,
    countryCode: text,
    continentCode: text,
    regionName: text,
    city: text,
    isp: text,
    org: text,
    as: text,
    asname: text,
  })
  .passthrough();

// C0/C1 control characters; NUL in particular makes Postgres reject the row
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

function clean(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const cleaned = value.replace(CONTROL_CHARACTERS, '').trim();
  // By code point, so a cut never splits a surrogate pair
  return cleaned === '' ? null : [...cleaned].slice(0, max).join('');
}

/** `AS13335 Cloudflare, Inc.` -> number and the organization that follows. */
function parseAs(value: string | null | undefined): { asn: number | null; organization: string | null } {
  const match = /^\s*AS(\d{1,10})(?:\s+(.*))?$/i.exec(value ?? '');
  if (!match) return { asn: null, organization: null };
  return { asn: toAsn(Number(match[1])), organization: match[2] ?? null };
}

/**
 * Reasons are a fixed vocabulary, stored in `lastError` and possibly shown:
 * text of the geo service is never copied into them.
 */
const UNAVAILABLE = 'unavailable';
const INVALID_RESPONSE = 'invalid response';
const TIMEOUT = 'timeout';

const transient = (reason: string): GeoLookupResult => ({ kind: 'transient_error', reason });

function parseEntry(ip: string, raw: unknown): GeoLookupResult {
  const parsed = entrySchema.safeParse(raw);
  if (!parsed.success) return transient(INVALID_RESPONSE);
  const entry = parsed.data;

  if (entry.error) {
    if (entry.error === NOT_FOUND_ERROR) return { kind: 'not_found' };
    // `timeout` is what the client puts in for a batch it could not fetch
    return transient(entry.error === TIMEOUT ? TIMEOUT : UNAVAILABLE);
  }
  if (entry.status && entry.status !== 'success') return transient(UNAVAILABLE);
  // The answer must be about the address that was asked
  if (entry.query && normalizeIp(entry.query) !== normalizeIp(ip)) {
    return transient(INVALID_RESPONSE);
  }

  const as = parseAs(entry.as);
  const location: GeoLocation = {
    countryCode: toCountryCode(entry.countryCode),
    countryName: clean(entry.country, GEO_FIELD_LIMITS.name),
    continentCode: toContinentCode(entry.continentCode),
    regionName: clean(entry.regionName, GEO_FIELD_LIMITS.name),
    city: clean(entry.city, GEO_FIELD_LIMITS.name),
    asn: as.asn,
    asOrg: clean(entry.asname, GEO_FIELD_LIMITS.organization) ?? clean(as.organization, GEO_FIELD_LIMITS.organization),
    isp: clean(entry.isp, GEO_FIELD_LIMITS.organization) ?? clean(entry.org, GEO_FIELD_LIMITS.organization),
  };
  return { kind: 'found', location };
}

/**
 * Turns the raw `/bulk` answer for `ips` into one result per address, in the
 * same order. The service replies by position, so results are matched by index
 * and the length is checked; a reply of the wrong shape or length is a
 * transient failure of the whole batch, never a guess.
 */
export function parseGeoResponse(ips: string[], payload: unknown): GeoLookupResult[] {
  if (!Array.isArray(payload)) {
    const reason =
      payload !== null && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? UNAVAILABLE
        : INVALID_RESPONSE;
    return ips.map(() => transient(reason));
  }
  if (payload.length !== ips.length) {
    return ips.map(() => transient(INVALID_RESPONSE));
  }
  return ips.map((ip, index) => parseEntry(ip, payload[index]));
}
