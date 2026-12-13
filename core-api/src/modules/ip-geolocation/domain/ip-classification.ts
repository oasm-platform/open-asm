import { isIP } from 'node:net';
import { ipType, toBlockList } from '@/common/utils/ip-range.util';

/**
 * Addresses that never identify a host on the internet, so they have no
 * meaningful location: the ranges `isPublicIp` rejects plus the rest of the
 * IANA special-purpose registries (documentation, benchmarking, multicast,
 * reserved, limited broadcast). `isPublicIp` itself is left alone: other
 * code takes security decisions with it.
 *
 * `::ffff:0:0/96` is absent on purpose: `normalizeIp` opens mapped addresses
 * first, so they are judged by their IPv4 part.
 */
const NON_GEOLOCATABLE_RANGES = toBlockList([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '255.255.255.255/32',
  '::/128',
  '::1/128',
  '100::/64',
  '2001:db8::/32',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
]);

const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

/**
 * Canonical text of an IP literal: lowercase, compressed IPv6. An IPv4-mapped
 * address stays IPv6 (`::ffff:808:808`). Null for anything that is not
 * exactly one IP literal (a zone id, a CIDR, brackets, surrounding spaces).
 *
 * This is the form to store: Postgres compares `inet` values by family, so
 * `'::ffff:8.8.8.8'::inet = '8.8.8.8'::inet` is false, and a geolocation row
 * only joins its observation when both hold the address as it was observed.
 */
export function canonicalIp(ip: string): string | null {
  if (typeof ip !== 'string' || isIP(ip) === 0 || ip.includes('%')) return null;
  if (isIP(ip) === 4) return ip;

  // The WHATWG URL parser prints IPv6 in its canonical compressed form.
  return new URL(`http://[${ip}]`).hostname.slice(1, -1);
}

/**
 * The address as the internet sees it: `canonicalIp` with an IPv4-mapped
 * address opened into plain IPv4. Use it to classify an address and to ask a
 * provider about it, never as the key of a stored row.
 */
export function normalizeIp(ip: string): string | null {
  const canonical = canonicalIp(ip);
  if (canonical === null) return null;
  const mapped = MAPPED_HEX.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** Whether `ip` is a valid literal that can have a location (see the ranges above). */
export function isGeolocatableIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (normalized === null) return false;
  const type = ipType(normalized);
  return type !== null && !NON_GEOLOCATABLE_RANGES.check(normalized, type);
}
