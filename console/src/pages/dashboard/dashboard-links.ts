// The /assets and /vulnerabilities searches the dashboard cards link to. Pure, so each one is tested for its exact params.
import { addDays, addMonths, format, subDays } from 'date-fns';
import { assetTerm } from '@/pages/assets/asset-links';

/** The host inventory narrowed to exactly one host (an equality term: a substring match would open the wrong one). */
export const hostAssetsSearch = (host: string) => ({ tab: 'host' as const, page: 1, q: assetTerm('host', host) });

/** The technology inventory narrowed to exactly one technology. */
export const technologyAssetsSearch = (name: string) => ({ tab: 'technology' as const, page: 1, q: assetTerm('tech', name) });

/** The certificate expiry window of the TLS tab: inclusive days (yyyy-MM-dd), either end optional. */
export interface TlsExpiryWindow {
  expiresFrom?: string;
  expiresTo?: string;
}

const day = (date: Date): string => format(date, 'yyyy-MM-dd');

/**
 * The windows of the TLS card's four expiry buckets. They split the days once: each ends the day before the next
 * starts. Months are added with date-fns, which clamps to the end of a shorter month (31 Jan + 1 month = 28/29 Feb)
 * where `setMonth` would roll into the next one (3 Mar).
 */
export function tlsBucketWindows(today: Date): Record<'expired' | 'month' | 'threeMonths' | 'valid', TlsExpiryWindow> {
  const inOneMonth = addMonths(today, 1);
  const inThreeMonths = addMonths(today, 3);
  return {
    expired: { expiresTo: day(subDays(today, 1)) },
    month: { expiresFrom: day(today), expiresTo: day(subDays(inOneMonth, 1)) },
    threeMonths: { expiresFrom: day(inOneMonth), expiresTo: day(subDays(inThreeMonths, 1)) },
    valid: { expiresFrom: day(inThreeMonths) },
  };
}

/**
 * What "expired or expiring within `days` days" counts: everything that ends up to `days` days from today, the
 * already expired included (the server's insight adds the two), so there is no lower bound.
 */
export const tlsExpiringWindow = (today: Date, days: number): TlsExpiryWindow => ({ expiresTo: day(addDays(today, days)) });

/** The TLS tab, soonest expiry first, narrowed to a window. */
export const tlsExpirySearch = (window: TlsExpiryWindow) => ({
  tab: 'tls' as const,
  page: 1,
  sortBy: 'not_after',
  sortOrder: 'ASC' as const,
  ...window,
});
