import { addDays, format, parseISO } from 'date-fns';
import { describe, expect, it } from 'vitest';
import { hostAssetsSearch, technologyAssetsSearch, tlsBucketWindows, tlsExpirySearch, tlsExpiringWindow } from './dashboard-links';

describe('hostAssetsSearch', () => {
  it('opens the host list on an equality term, on page 1, with no page size override', () => {
    const search = hostAssetsSearch('api.example.com');
    expect(search).toEqual({ tab: 'host', page: 1, q: 'host:api.example.com' });
    expect(search).not.toHaveProperty('pageSize');
  });

  it('quotes a host the way the filter bar would, so a substring can never match another host', () => {
    expect(hostAssetsSearch('a b').q).toBe('host:"a b"');
    expect(hostAssetsSearch('a,b').q).toBe('host:"a,b"');
    expect(hostAssetsSearch('say "hi"').q).toBe('host:"say \\"hi\\""');
  });
});

describe('technologyAssetsSearch', () => {
  it('opens the technology list on a tech term, on page 1, with no page size override', () => {
    const search = technologyAssetsSearch('Nginx');
    expect(search).toEqual({ tab: 'technology', page: 1, q: 'tech:Nginx' });
    expect(search).not.toHaveProperty('pageSize');
  });

  it('quotes names with spaces', () => {
    expect(technologyAssetsSearch('Microsoft ASP.NET').q).toBe('tech:"Microsoft ASP.NET"');
  });
});

describe('tlsBucketWindows', () => {
  it('gives the exact day windows for an ordinary date', () => {
    expect(tlsBucketWindows(new Date(2026, 5, 15))).toEqual({
      expired: { expiresTo: '2026-06-14' },
      month: { expiresFrom: '2026-06-15', expiresTo: '2026-07-14' },
      threeMonths: { expiresFrom: '2026-07-15', expiresTo: '2026-09-14' },
      valid: { expiresFrom: '2026-09-15' },
    });
  });

  it('adds months without rolling over: 31 January + 1 month ends in February, not March', () => {
    expect(tlsBucketWindows(new Date(2026, 0, 31))).toEqual({
      expired: { expiresTo: '2026-01-30' },
      month: { expiresFrom: '2026-01-31', expiresTo: '2026-02-27' },
      threeMonths: { expiresFrom: '2026-02-28', expiresTo: '2026-04-29' },
      valid: { expiresFrom: '2026-04-30' },
    });
    // A leap year keeps the 29th.
    expect(tlsBucketWindows(new Date(2028, 0, 31)).month).toEqual({ expiresFrom: '2028-01-31', expiresTo: '2028-02-28' });
  });

  it('never overlaps and never leaves a gap, on any day of the year', () => {
    const nextDay = (value: string | undefined): string => format(addDays(parseISO(value ?? ''), 1), 'yyyy-MM-dd');
    for (let offset = 0; offset < 366; offset++) {
      const today = addDays(new Date(2027, 0, 1), offset);
      const { expired, month, threeMonths, valid } = tlsBucketWindows(today);
      expect(nextDay(expired.expiresTo), format(today, 'yyyy-MM-dd')).toBe(month.expiresFrom);
      expect(nextDay(month.expiresTo), format(today, 'yyyy-MM-dd')).toBe(threeMonths.expiresFrom);
      expect(nextDay(threeMonths.expiresTo), format(today, 'yyyy-MM-dd')).toBe(valid.expiresFrom);
    }
  });
});

describe('tlsExpiringWindow / tlsExpirySearch', () => {
  it('ends `days` days from today with no lower bound, because the count includes the certificates already expired', () => {
    expect(tlsExpiringWindow(new Date(2026, 0, 31), 30)).toEqual({ expiresTo: '2026-03-02' });
    expect(tlsExpiringWindow(new Date(2026, 5, 15), 7)).toEqual({ expiresTo: '2026-06-22' });
  });

  it('opens the TLS tab sorted by expiry with the window in the search', () => {
    expect(tlsExpirySearch({ expiresTo: '2026-03-02' })).toEqual({ tab: 'tls', page: 1, sortBy: 'not_after', sortOrder: 'ASC', expiresTo: '2026-03-02' });
    expect(tlsExpirySearch({ expiresFrom: '2026-06-15', expiresTo: '2026-07-14' })).toEqual({
      tab: 'tls',
      page: 1,
      sortBy: 'not_after',
      sortOrder: 'ASC',
      expiresFrom: '2026-06-15',
      expiresTo: '2026-07-14',
    });
  });
});
