import { parseGeoResponse } from './geo-response.parser';

const success = (overrides: Record<string, unknown> = {}) => ({
  query: '8.8.8.8',
  status: 'success',
  continent: 'North America',
  continentCode: 'NA',
  country: 'United States',
  countryCode: 'US',
  region: '',
  regionName: 'California',
  city: 'Mountain View',
  district: '',
  zip: '',
  lat: 37.422,
  lon: -122.085,
  timezone: 'America/Los_Angeles',
  offset: -28800,
  currency: '',
  isp: 'Google LLC',
  org: 'Google LLC',
  as: 'AS15169 Google LLC',
  asname: 'Google LLC',
  ...overrides,
});

describe('parseGeoResponse', () => {
  it('maps a successful entry to a found location (no coordinates are kept)', () => {
    const [result] = parseGeoResponse(['8.8.8.8'], [success()]);

    expect(result).toEqual({
      kind: 'found',
      location: {
        countryCode: 'US',
        countryName: 'United States',
        continentCode: 'NA',
        regionName: 'California',
        city: 'Mountain View',
        asn: 15169,
        asOrg: 'Google LLC',
        isp: 'Google LLC',
      },
    });
  });

  it('matches results to inputs by position', () => {
    const results = parseGeoResponse(
      ['8.8.8.8', '10.0.0.1', '1.1.1.1'],
      [success(), { error: 'IP not found' }, success({ query: '1.1.1.1', countryCode: 'AU' })],
    );

    expect(results.map((r) => r.kind)).toEqual(['found', 'not_found', 'found']);
    expect(results[2]).toMatchObject({ location: { countryCode: 'AU' } });
  });

  describe('errors', () => {
    it('"IP not found" is a definitive not_found', () => {
      expect(parseGeoResponse(['8.8.8.8'], [{ error: 'IP not found' }])).toEqual([{ kind: 'not_found' }]);
    });

    it('"databases not fully loaded" is transient', () => {
      const [result] = parseGeoResponse(['8.8.8.8'], [{ error: 'GeoIP databases not fully loaded' }]);

      expect(result).toMatchObject({ kind: 'transient_error' });
      // A fixed reason: the text of the service answer is never stored
      expect((result as { reason: string }).reason).toBe('unavailable');
    });

    it('any other error is transient', () => {
      expect(parseGeoResponse(['8.8.8.8'], [{ error: 'boom' }])[0].kind).toBe('transient_error');
    });

    it('a status other than success is transient', () => {
      expect(parseGeoResponse(['8.8.8.8'], [success({ status: 'fail' })])[0].kind).toBe('transient_error');
    });

    it('an entry that is not an object is transient', () => {
      const results = parseGeoResponse(['8.8.8.8', '1.1.1.1', '9.9.9.9'], [null, 'text', 42]);

      expect(results.map((r) => r.kind)).toEqual(['transient_error', 'transient_error', 'transient_error']);
    });

    it('an entry with a field of the wrong type is transient, the others are unaffected', () => {
      const results = parseGeoResponse(
        ['8.8.8.8', '1.1.1.1'],
        [success({ city: { nested: true } }), success({ query: '1.1.1.1' })],
      );

      expect(results.map((r) => r.kind)).toEqual(['transient_error', 'found']);
    });
  });

  describe('query echo', () => {
    it('an echoed address that is not the one asked about is transient', () => {
      const [result] = parseGeoResponse(['8.8.8.8'], [success({ query: '1.1.1.1' })]);

      expect(result.kind).toBe('transient_error');
    });

    it('accepts another spelling of the same IPv6 address', () => {
      const [result] = parseGeoResponse(['2606:4700::1111'], [success({ query: '2606:4700:0:0:0:0:0:1111' })]);

      expect(result.kind).toBe('found');
    });

    it('does not require the echo (not-found entries have none)', () => {
      const [result] = parseGeoResponse(['8.8.8.8'], [success({ query: undefined })]);

      expect(result.kind).toBe('found');
    });
  });

  describe('whole-response problems', () => {
    it('a response of another length makes every result transient', () => {
      const results = parseGeoResponse(['8.8.8.8', '1.1.1.1'], [success()]);

      expect(results).toHaveLength(2);
      expect(results.every((r) => r.kind === 'transient_error')).toBe(true);
    });

    it.each([
      ['an object', { error: 'GeoIP databases not fully loaded' }],
      ['null', null],
      ['a string', 'oops'],
    ])('%s instead of an array makes every result transient', (_label, payload) => {
      const results = parseGeoResponse(['8.8.8.8', '1.1.1.1'], payload);

      expect(results).toHaveLength(2);
      expect(results.every((r) => r.kind === 'transient_error')).toBe(true);
    });

    it('returns nothing for no addresses', () => {
      expect(parseGeoResponse([], [])).toEqual([]);
    });
  });

  describe('field cleaning', () => {
    const location = (overrides: Record<string, unknown>) => {
      const [result] = parseGeoResponse(['8.8.8.8'], [success(overrides)]);
      if (result.kind !== 'found') throw new Error('expected found');
      return result.location;
    };

    it('cuts long strings to the column sizes', () => {
      const loc = location({
        country: 'c'.repeat(500),
        regionName: 'r'.repeat(500),
        city: 'y'.repeat(500),
        isp: 'i'.repeat(500),
        asname: 'a'.repeat(500),
      });

      expect(loc.countryName).toHaveLength(100);
      expect(loc.regionName).toHaveLength(100);
      expect(loc.city).toHaveLength(100);
      expect(loc.isp).toHaveLength(200);
      expect(loc.asOrg).toHaveLength(200);
    });

    it.each([
      ['vn', 'VN'],
      [' us ', 'US'],
      ['XYZ', null],
      ['', null],
      ['V1', null],
      ['<script>', null],
    ])('normalizes country code %p to %p', (raw, expected) => {
      expect(location({ countryCode: raw }).countryCode).toBe(expected);
    });

    it('applies the same rule to the continent code', () => {
      expect(location({ continentCode: 'eu' }).continentCode).toBe('EU');
      expect(location({ continentCode: 'Europe' }).continentCode).toBeNull();
    });

    it.each([
      ['AS13335 Cloudflare', 13335],
      ['AS13335', 13335],
      ['as64512 Lowercase', 64512],
      ['AS4294967295 Max', 4294967295],
      ['AS4294967296 Too big', null],
      ['AS0 Zero', null],
      ['', null],
      ['garbage', null],
    ])('parses the ASN out of %p', (raw, expected) => {
      expect(location({ as: raw }).asn).toBe(expected);
    });

    it('takes the AS organization from asname, else from the rest of "as"', () => {
      expect(location({ as: 'AS13335 Cloudflare, Inc.', asname: 'CLOUDFLARENET' }).asOrg).toBe('CLOUDFLARENET');
      expect(location({ as: 'AS13335 Cloudflare, Inc.', asname: '' }).asOrg).toBe('Cloudflare, Inc.');
      expect(location({ as: 'AS13335', asname: undefined }).asOrg).toBeNull();
    });

    it('turns empty or blank strings into null and trims the rest', () => {
      const loc = location({ city: '   ', regionName: '', isp: '  Acme  ' });

      expect(loc.city).toBeNull();
      expect(loc.regionName).toBeNull();
      expect(loc.isp).toBe('Acme');
    });

    it('removes control characters, NUL included: Postgres text cannot store them', () => {
      const loc = location({ city: 'Ha\u0000noi\n', isp: 'A\u0007B' });

      expect(loc.city).toBe('Hanoi');
      expect(loc.isp).toBe('AB');
    });

    it('keeps an entry with no usable data as found with null values', () => {
      const loc = location({
        countryCode: '',
        country: '',
        continentCode: '',
        regionName: '',
        city: '',
        isp: '',
        org: '',
        as: '',
        asname: '',
      });

      expect(loc).toEqual({
        countryCode: null,
        countryName: null,
        continentCode: null,
        regionName: null,
        city: null,
        asn: null,
        asOrg: null,
        isp: null,
      });
    });
  });

  describe('fixed failure reasons and continent codes', () => {
    const reasonOf = (payload: unknown) => (parseGeoResponse(['8.8.8.8'], payload)[0] as { reason: string }).reason;

    it('never copies text from the service into a reason', () => {
      const hostile = 'connect ECONNREFUSED 10.9.9.9:4360\nSet-Cookie: x';
      expect(reasonOf([{ error: hostile }])).toBe('unavailable');
      expect(reasonOf([{ status: hostile }])).toBe('unavailable');
      expect(reasonOf({ error: hostile })).toBe('unavailable');
      expect(reasonOf('nope')).toBe('invalid response');
      expect(reasonOf([42])).toBe('invalid response');
      expect(reasonOf([{ query: '1.1.1.1', status: 'success' }])).toBe('invalid response');
      expect(reasonOf([])).toBe('invalid response');
    });

    it('keeps the continent code OC (Oceania) and uppercases a lower-case one', () => {
      const [oc] = parseGeoResponse(['1.1.1.1'], [{ query: '1.1.1.1', countryCode: 'AU', continentCode: 'OC' }]);
      expect(oc).toMatchObject({ kind: 'found', location: { countryCode: 'AU', continentCode: 'OC' } });
      const [lower] = parseGeoResponse(['1.1.1.1'], [{ query: '1.1.1.1', countryCode: 'AU', continentCode: 'oc' }]);
      expect(lower).toMatchObject({ location: { continentCode: 'OC' } });
    });

    it.each(['', 'O', 'OCE', 'O1', '1C'])('drops the malformed continent code %j', (continentCode) => {
      const [result] = parseGeoResponse(['1.1.1.1'], [{ query: '1.1.1.1', countryCode: 'AU', continentCode }]);
      expect(result).toMatchObject({ kind: 'found', location: { countryCode: 'AU', continentCode: null } });
    });
  });
});
