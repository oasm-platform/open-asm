import type { QueryClient } from '@tanstack/react-query';
import {
  getApiKeysControllerListQueryKey,
  type ApiKeyDto,
} from '@/services/apis/gen/queries';

/** Mirrors the server's API_KEY_MAX_TTL_DAYS and API_KEY_DEFAULT_TTL_DAYS. */
export const API_KEY_MAX_TTL_DAYS = 365;
export const API_KEY_DEFAULT_TTL_DAYS = 90;
/** Mirrors the server's API_KEY_TOKEN_PREFIX: every token starts with it. */
export const API_KEY_TOKEN_PREFIX = 'oasm_';
/** A key nobody has used for this long is flagged in the list. */
export const API_KEY_UNUSED_DAYS = 90;

/** Every API key query key starts with this path, taken from the generated client. */
const API_KEYS_QUERY_PREFIX: string = getApiKeysControllerListQueryKey()[0];

const DAY_MS = 86_400_000;
/** Keeps a client-computed expiry inside the server's "within 365 days" window despite latency and clock skew. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * Marks every API key query stale: the list, the workspace list and the
 * grantable scopes all depend on the owner's current permissions, so they
 * must be refetched after a key changes and after permission groups change.
 */
export function invalidateApiKeyQueries(queryClient: QueryClient) {
  return queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey.some(
        (part) => typeof part === 'string' && part.startsWith(API_KEYS_QUERY_PREFIX),
      ),
  });
}

/** What is left to recognise a key by: oasm_<publicId>_, an ellipsis for the hidden secret, then its last 3 characters. */
export function tokenHint(key: Pick<ApiKeyDto, 'publicId' | 'lastChars'>): string {
  return `${API_KEY_TOKEN_PREFIX}${key.publicId}_…${key.lastChars}`;
}

/** An active key that has gone API_KEY_UNUSED_DAYS without a call (never used counts from creation). */
export function isUnused(key: ApiKeyDto, now = Date.now()): boolean {
  if (key.status !== 'active') return false;
  const reference = Date.parse(key.lastUsedAt ?? key.createdAt);
  return Number.isFinite(reference) && now - reference >= API_KEY_UNUSED_DAYS * DAY_MS;
}

/** The latest expiry (ms) the server accepts: max TTL from `now`, minus a margin for latency and clock skew. */
function latestExpiryMs(now: number): number {
  return now + API_KEY_MAX_TTL_DAYS * DAY_MS - EXPIRY_MARGIN_MS;
}

/** ISO expiry `days` from now, never past the server's 365-day limit. */
export function expiryInDays(days: number, now = Date.now()): string {
  return new Date(Math.min(now + days * DAY_MS, latestExpiryMs(now))).toISOString();
}

/** yyyy-mm-dd of a local date, the value format of <input type="date">. */
export function toDateInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Bounds of the custom expiry date: tomorrow up to 365 days ahead. */
export function customExpiryBounds(now = new Date()) {
  const min = new Date(now);
  min.setDate(min.getDate() + 1);
  const max = new Date(now);
  max.setDate(max.getDate() + API_KEY_MAX_TTL_DAYS - 1);
  return { min: toDateInputValue(min), max: toDateInputValue(max) };
}

/**
 * ISO expiry for a custom yyyy-mm-dd pick: the end of that local day, or null
 * when the date is missing, malformed or outside the allowed bounds.
 */
export function expiryFromDate(value: string, now = new Date()): string | null {
  const { min, max } = customExpiryBounds(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < min || value > max) return null;
  const [year, month, day] = value.split('-').map(Number);
  const endOfDay = new Date(year, month - 1, day, 23, 59, 59);
  return new Date(Math.min(endOfDay.getTime(), latestExpiryMs(now.getTime()))).toISOString();
}

/** Groups permission keys by resource (`asset.read` → asset), resources and keys sorted. */
export function groupScopesByResource(scopes: string[]): Array<[string, string[]]> {
  const groups = new Map<string, string[]>();
  for (const scope of scopes) {
    const resource = scope.split('.')[0];
    groups.set(resource, [...(groups.get(resource) ?? []), scope]);
  }
  return [...groups.entries()]
    .map(([resource, keys]): [string, string[]] => [resource, keys.sort()])
    .sort(([a], [b]) => a.localeCompare(b));
}
