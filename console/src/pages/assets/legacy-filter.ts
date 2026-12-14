// Old /assets links -> the `q` query. The router parses `?ports=443` into a number, so values may be strings,
// numbers or arrays of either. The page keeps these params in its route schema only so old links still parse;
// useFilterState runs the adapter once and removes them from the URL.
import type { LegacyAdapter } from '@/components/filter-bar';
import { quoteValue } from '@/components/filter-bar/query-language';
import { isValid, parseISO } from 'date-fns';

type SearchRecord = Record<string, unknown>;

/** Old list param -> qualifier of the field it filtered. */
const LEGACY_LISTS = {
  hosts: 'host',
  ports: 'port',
  ipAddresses: 'ip',
  techs: 'tech',
  urls: 'url',
  statusCodes: 'status-code',
  tlsHosts: 'tls-host',
} as const;

export const LEGACY_FILTER_KEYS = [...Object.keys(LEGACY_LISTS), 'isNew', 'startDate', 'endDate'] as const;

/** A comma separated string or number splits (like the old toArray did); an array is taken as it is. */
function listValues(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' || typeof raw === 'number' ? String(raw).split(',') : [];
  return values.filter(Boolean);
}

const DAY = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/;
/** The calendar day of a legacy date param (`2026-01-31`, or a datetime starting with one); undefined for anything else, a day the calendar does not have included. */
export function legacyDay(raw: unknown): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const day = typeof value === 'string' ? DAY.exec(value)?.[1] : undefined;
  return day && isValid(parseISO(day)) ? day : undefined;
}

/** The two bounds of a legacy window in order: a reversed pair would ask for an empty range, so it is swapped. */
function orderedDays(startRaw: unknown, endRaw: unknown): { from?: string; to?: string } {
  const start = legacyDay(startRaw);
  const end = legacyDay(endRaw);
  return start && end && start > end ? { from: end, to: start } : { from: start, to: end };
}

/**
 * startDate / endDate filtered the service's creation date (the host's on Hosts) and map to `created:from..to`,
 * a single bound being an open comparison (`>=from`, `<=to`, the canonical spelling). On the TLS tab they meant the certificate's expiry instead, which `created`
 * cannot express: see migrateTlsExpiry.
 */
export const legacyAssetSearch: LegacyAdapter = (search) => {
  const parts: string[] = [];
  const remove: string[] = [];

  for (const [key, qualifier] of Object.entries(LEGACY_LISTS)) {
    if (search[key] === undefined) continue;
    remove.push(key);
    const values = listValues(search[key]);
    if (values.length > 0) parts.push(`${qualifier}:${values.map(quoteValue).join(',')}`);
  }

  // Notification links say `?isNew=true`, which the router parses to a boolean. `false` never filtered anything.
  if (search.isNew !== undefined) {
    remove.push('isNew');
    const isNew = Array.isArray(search.isNew) ? search.isNew[0] : search.isNew;
    if (isNew === true || isNew === 'true') parts.push('is:new');
  }

  if (search.tab !== 'tls') {
    for (const key of ['startDate', 'endDate']) if (search[key] !== undefined) remove.push(key);
    const { from, to } = orderedDays(search.startDate, search.endDate);
    if (from && to) parts.push(`created:${from}..${to}`);
    else if (from) parts.push(`created:>=${from}`);
    else if (to) parts.push(`created:<=${to}`);
  }

  return remove.length > 0 ? { q: parts.join(' ') || undefined, remove } : undefined;
};

/** What the TLS tab's date window is called in the URL now: the certificate's expiry day range. */
export const TLS_EXPIRY_PARAMS = ['expiresFrom', 'expiresTo'] as const;

/**
 * On the TLS tab the old startDate / endDate bound the certificate's `notAfter` (the dashboard's "expires in a
 * month" links). They become expiresFrom / expiresTo so they cannot be mistaken for the `created` range of the
 * other tabs when the user switches tab. Returns the new search, or undefined when there is nothing to move.
 */
export function migrateTlsExpiry(search: SearchRecord): SearchRecord | undefined {
  if (search.tab !== 'tls' || (search.startDate === undefined && search.endDate === undefined)) return undefined;
  const next: SearchRecord = { ...search };
  delete next.startDate;
  delete next.endDate;
  const { from, to } = orderedDays(search.startDate, search.endDate);
  if (from) next.expiresFrom = from;
  if (to) next.expiresTo = to;
  return next;
}

/** The search after a switch to `tab`: the expiry window belongs to the TLS tab alone, so it does not come back with it later. */
export function searchForTab(search: SearchRecord, tab: string): SearchRecord {
  const next: SearchRecord = { ...search, tab };
  if (tab !== 'tls') for (const key of TLS_EXPIRY_PARAMS) delete next[key];
  return next;
}

/** The certificate expiry window of the TLS tab, as the `startDate` / `endDate` the TLS endpoint takes. */
export function tlsExpiryOf(search: SearchRecord): { startDate?: string; endDate?: string } | undefined {
  const { from: startDate, to: endDate } = orderedDays(search.expiresFrom, search.expiresTo);
  return startDate || endDate ? { ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) } : undefined;
}
