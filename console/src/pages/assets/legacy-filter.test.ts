import { describe, expect, it } from 'vitest';
import { encodeFilter } from '@/components/filter-builder/filter-model';
import { migrateLegacySearch } from '@/components/filter-bar/use-filter-state';
import { ASSET_FILTER_FIELDS } from './asset-filter-fields';
import { legacyAssetSearch, legacyDay, migrateTlsExpiry, searchForTab, tlsExpiryOf } from './legacy-filter';

const q = (search: Record<string, unknown>) => legacyAssetSearch(search)?.q;
const removed = (search: Record<string, unknown>) => legacyAssetSearch(search)?.remove;

describe('legacyAssetSearch', () => {
  it('maps every legacy list param to its qualifier', () => {
    expect(q({ hosts: 'a.com' })).toBe('host:a.com');
    expect(q({ ports: '443' })).toBe('port:443');
    expect(q({ ipAddresses: '1.2.3.4' })).toBe('ip:1.2.3.4');
    expect(q({ techs: 'nginx' })).toBe('tech:nginx');
    expect(q({ urls: 'https://a.com/x' })).toBe('url:https://a.com/x');
    expect(q({ statusCodes: '404' })).toBe('status-code:404');
    expect(q({ tlsHosts: 'a.com' })).toBe('tls-host:a.com');
  });

  it('reads the numbers the router parses out of ?ports=443 and ?statusCodes=200', () => {
    expect(q({ ports: 443 })).toBe('port:443');
    expect(q({ statusCodes: 200 })).toBe('status-code:200');
    expect(q({ ports: [443, 8080], statusCodes: [200, 404] })).toBe('port:443,8080 status-code:200,404');
    expect(removed({ ports: 443 })).toEqual(['ports']);
  });

  it('splits comma separated strings and numbers like the old toArray did, and takes arrays whole', () => {
    expect(q({ techs: 'nginx,php' })).toBe('tech:nginx,php');
    expect(q({ hosts: ['a.com', 'b.com'] })).toBe('host:a.com,b.com');
    expect(q({ hosts: ['a,b'] })).toBe('host:"a,b"');
    expect(q({ hosts: ',a.com,,' })).toBe('host:a.com');
  });

  it('quotes values the query language would otherwise misread', () => {
    expect(q({ techs: ['Apache HTTP Server'] })).toBe('tech:"Apache HTTP Server"');
    expect(q({ urls: ['https://a.com/?q="x"'] })).toBe('url:"https://a.com/?q=\\"x\\""');
  });

  it('turns a notification link ?isNew=true into is:new, whether it parsed to a boolean or not', () => {
    for (const isNew of [true, 'true']) {
      expect(legacyAssetSearch({ tab: 'urls', isNew })).toEqual({ q: 'is:new', remove: ['isNew'] });
    }
    // false never filtered anything: the param is removed and nothing is added
    expect(legacyAssetSearch({ isNew: false })).toEqual({ q: undefined, remove: ['isNew'] });
    expect(legacyAssetSearch({ isNew: 'false' })).toEqual({ q: undefined, remove: ['isNew'] });
  });

  it('turns startDate / endDate into a created range, a comparison for a single bound', () => {
    expect(legacyAssetSearch({ tab: 'host', startDate: '2026-01-01', endDate: '2026-01-31' })).toEqual({
      q: 'created:2026-01-01..2026-01-31',
      remove: ['startDate', 'endDate'],
    });
    expect(legacyAssetSearch({ startDate: '2026-01-01' })).toEqual({ q: 'created:>=2026-01-01', remove: ['startDate'] });
    expect(legacyAssetSearch({ endDate: '2026-01-31' })).toEqual({ q: 'created:<=2026-01-31', remove: ['endDate'] });
  });

  it('reads the day of a datetime and drops a date it cannot read', () => {
    expect(legacyDay('2026-01-31T10:00:00Z')).toBe('2026-01-31');
    expect(legacyDay(['2026-01-31'])).toBe('2026-01-31');
    expect(legacyDay('yesterday')).toBeUndefined();
    expect(legacyDay(20260131)).toBeUndefined();
    expect(legacyAssetSearch({ startDate: 'yesterday' })).toEqual({ q: undefined, remove: ['startDate'] });
  });

  it('leaves startDate / endDate to migrateTlsExpiry on the TLS tab', () => {
    expect(legacyAssetSearch({ tab: 'tls', startDate: '2026-01-01', endDate: '2026-02-01' })).toBeUndefined();
    expect(legacyAssetSearch({ tab: 'tls', startDate: '2026-01-01', ports: 443 })).toEqual({ q: 'port:443', remove: ['ports'] });
  });

  it('combines every legacy param into one query', () => {
    expect(
      q({ tab: 'port', hosts: 'a.com', ports: 443, ipAddresses: '1.2.3.4', techs: 'nginx', urls: 'https://a/x', statusCodes: 200, tlsHosts: 'a.com', isNew: true, startDate: '2026-01-01', endDate: '2026-01-31' }),
    ).toBe('host:a.com port:443 ip:1.2.3.4 tech:nginx url:https://a/x status-code:200 tls-host:a.com is:new created:2026-01-01..2026-01-31');
  });

  it('has nothing to do for a current URL', () => {
    expect(legacyAssetSearch({ tab: 'service', q: 'host:a.com', page: 2 })).toBeUndefined();
  });
});

describe('migrateLegacySearch with the assets fields', () => {
  const migrate = (search: Record<string, unknown>) => migrateLegacySearch(search, ASSET_FILTER_FIELDS, legacyAssetSearch);

  it('produces a query the registry accepts, and is idempotent', () => {
    const result = migrate({ tab: 'port', ports: 443, hosts: 'A.com', startDate: '2026-01-01', filter: 'login' });
    expect(result).toEqual({
      q: 'host:a.com port:443 created:>=2026-01-01 login',
      remove: ['hosts', 'ports', 'startDate', 'filter'],
    });
    expect(migrate({ tab: 'port', q: result?.q })).toBeUndefined();
  });

  it('moves an old where tree into q and keeps an existing q', () => {
    const where = encodeFilter({
      logic: 'and',
      items: [
        { field: 'country', op: 'eq', value: 'VN' },
        { field: 'ip', op: 'inSubnet', value: ['10.0.0.0/8'] },
      ],
    });
    expect(migrate({ q: 'tag:prod', where })).toEqual({ q: 'tag:prod country:VN ip:10.0.0.0/8', remove: ['where'] });
  });

  it('keeps an OR tree as the advanced filter', () => {
    const where = encodeFilter({ logic: 'or', items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'host', op: 'eq', value: 'b' }] });
    expect(migrate({ where })).toBeUndefined();
  });
});

describe('TLS expiry window', () => {
  it('moves the old startDate / endDate of the TLS tab to expiresFrom / expiresTo', () => {
    expect(migrateTlsExpiry({ tab: 'tls', page: 1, startDate: '2026-03-01', endDate: '2026-03-31T00:00:00Z' })).toEqual({
      tab: 'tls',
      page: 1,
      expiresFrom: '2026-03-01',
      expiresTo: '2026-03-31',
    });
    expect(migrateTlsExpiry({ tab: 'tls', endDate: '2026-03-31' })).toEqual({ tab: 'tls', expiresTo: '2026-03-31' });
    expect(migrateTlsExpiry({ tab: 'tls', startDate: 'soon' })).toEqual({ tab: 'tls' });
  });

  it('does nothing on other tabs or without the params', () => {
    expect(migrateTlsExpiry({ tab: 'host', startDate: '2026-03-01' })).toBeUndefined();
    expect(migrateTlsExpiry({ tab: 'tls', page: 2 })).toBeUndefined();
  });

  it('reads the window back as the TLS endpoint params', () => {
    expect(tlsExpiryOf({ expiresFrom: '2026-03-01', expiresTo: '2026-03-31' })).toEqual({ startDate: '2026-03-01', endDate: '2026-03-31' });
    expect(tlsExpiryOf({ expiresTo: '2026-03-31' })).toEqual({ endDate: '2026-03-31' });
    expect(tlsExpiryOf({ expiresFrom: 'x' })).toBeUndefined();
    expect(tlsExpiryOf({})).toBeUndefined();
  });
});

describe('legacy dates and flags that are not what they seem', () => {
  it('ignores a day that does not exist on the calendar', () => {
    expect(legacyDay('2026-13-45')).toBeUndefined();
    expect(legacyDay('2026-02-30')).toBeUndefined();
    expect(legacyDay('2026-02-28')).toBe('2026-02-28');
    expect(legacyDay('2028-02-29')).toBe('2028-02-29');
    expect(q({ startDate: '2026-13-45' })).toBeUndefined();
    expect(q({ startDate: '2026-13-45', endDate: '2026-01-31' })).toBe('created:<=2026-01-31');
    expect(removed({ startDate: '2026-13-45' })).toEqual(['startDate']);
  });

  it('swaps a reversed created range instead of asking for an empty one', () => {
    expect(q({ startDate: '2026-02-01', endDate: '2026-01-01' })).toBe('created:2026-01-01..2026-02-01');
    expect(q({ startDate: '2026-01-01', endDate: '2026-01-01' })).toBe('created:2026-01-01..2026-01-01');
  });

  it('swaps a reversed TLS expiry window and drops an impossible bound', () => {
    expect(tlsExpiryOf({ expiresFrom: '2026-04-01', expiresTo: '2026-03-01' })).toEqual({ startDate: '2026-03-01', endDate: '2026-04-01' });
    expect(tlsExpiryOf({ expiresFrom: '2026-13-01', expiresTo: '2026-03-01' })).toEqual({ endDate: '2026-03-01' });
    expect(migrateTlsExpiry({ tab: 'tls', startDate: '2026-04-01', endDate: '2026-03-01' })).toEqual({
      tab: 'tls',
      expiresFrom: '2026-03-01',
      expiresTo: '2026-04-01',
    });
  });

  it('reads isNew as the first entry of an array', () => {
    expect(q({ isNew: ['true'] })).toBe('is:new');
    expect(q({ isNew: [true] })).toBe('is:new');
    expect(q({ isNew: ['false'] })).toBeUndefined();
    expect(removed({ isNew: ['true'] })).toEqual(['isNew']);
  });
});

describe('searchForTab', () => {
  const tls = { tab: 'tls', q: 'tag:prod', page: 2, expiresFrom: '2026-03-01', expiresTo: '2026-03-31' };

  it('drops the TLS expiry window when the tab changes away from TLS, keeping the rest', () => {
    expect(searchForTab(tls, 'service')).toEqual({ tab: 'service', q: 'tag:prod', page: 2 });
  });

  it('keeps the window while staying on the TLS tab', () => {
    expect(searchForTab(tls, 'tls')).toEqual(tls);
  });

  it('does not change the input', () => {
    searchForTab(tls, 'host');
    expect(tls.expiresFrom).toBe('2026-03-01');
  });
});
