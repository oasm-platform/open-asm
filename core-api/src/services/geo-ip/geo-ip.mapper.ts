// The package exports a bare function; a default import breaks in Jest, which compiles without interop
// eslint-disable-next-line @typescript-eslint/no-require-imports
import tzLookup = require('@photostructure/tz-lookup');
import type { GeoRecords } from './geo-database';
import type { GeoIp } from './geo-ip.service';

/** Entry of an address neither database knows. `geo-response.parser.ts` matches the text. */
export interface GeoIpNotFound {
  error: 'IP not found';
}

/** DB-IP Lite has no time zone: it is derived from the coordinates. */
function timezoneOf(location: { latitude?: number; longitude?: number; time_zone?: string } | undefined): string {
  if (location?.time_zone) return location.time_zone;
  const { latitude, longitude } = location ?? {};
  if (latitude === undefined || longitude === undefined) return '';
  // tzLookup throws on anything else
  const isOnEarth = Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
  return isOnEarth ? tzLookup(latitude, longitude) : '';
}

/** Current UTC offset of the zone in seconds; 0 when it is unknown. */
function utcOffsetOf(timezone: string): number {
  if (!timezone) return 0;
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' })
      .formatToParts(new Date())
      .find((part) => part.type === 'timeZoneName')?.value;
    const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name ?? '');
    if (!match) return 0;
    const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60;
    return match[1] === '-' ? -seconds : seconds;
  } catch (error: unknown) {
    // A zone this Node build does not know
    if (error instanceof RangeError) return 0;
    throw error;
  }
}

/**
 * The ip-api.com style entry the rest of the API works with. Unknown values
 * are empty strings (0 for numbers), as they always were.
 */
export function toGeoIp(ip: string, { city, asn }: GeoRecords): GeoIp | GeoIpNotFound {
  if (!city && !asn) return { error: 'IP not found' };

  const timezone = timezoneOf(city?.location);
  const organization = asn?.autonomous_system_organization ?? '';
  const [region, district] = city?.subdivisions ?? [];
  return {
    query: ip,
    status: 'success',
    continent: city?.continent?.names?.en ?? '',
    continentCode: city?.continent?.code ?? '',
    country: city?.country?.names?.en ?? '',
    countryCode: city?.country?.iso_code ?? '',
    region: region?.iso_code ?? '',
    regionName: region?.names?.en ?? '',
    city: city?.city?.names?.en ?? '',
    district: district?.names?.en ?? '',
    zip: city?.postal?.code ?? '',
    lat: city?.location?.latitude ?? 0,
    lon: city?.location?.longitude ?? 0,
    timezone,
    offset: utcOffsetOf(timezone),
    // Not in DB-IP Lite
    currency: '',
    isp: organization,
    org: organization,
    as: asn?.autonomous_system_number ? `AS${asn.autonomous_system_number} ${organization}`.trim() : '',
    asname: organization,
  };
}
