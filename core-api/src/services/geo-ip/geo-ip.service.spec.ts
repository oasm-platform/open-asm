import { InvalidInputError } from '@/common/errors/domain.errors';
import { Logger } from '@nestjs/common';
import type { GeoDatabase, GeoRecords } from './geo-database';
import { GeoProviderUnavailableError } from './geo-ip.errors';
import { GeoIpService } from './geo-ip.service';
import { toGeoIp } from './geo-ip.mapper';

const names = (en: string) => ({ en });

/** What DB-IP Lite holds for 8.8.8.8 (it has no ISO region code and no time zone). */
const GOOGLE = {
  city: {
    continent: { code: 'NA', geoname_id: 1, names: names('North America') },
    country: { iso_code: 'US', geoname_id: 2, names: names('United States') },
    subdivisions: [{ names: names('California') }],
    city: { names: names('Mountain View') },
    location: { latitude: 37.422, longitude: -122.085 },
  },
  asn: { autonomous_system_number: 15169, autonomous_system_organization: 'Google LLC' },
} as unknown as GeoRecords;
const NOTHING: GeoRecords = { city: null, asn: null };

describe('toGeoIp', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-23T00:00:00Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('gives the answer of the former geo-ip service, field for field', () => {
    expect(toGeoIp('8.8.8.8', GOOGLE)).toEqual({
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
    });
  });

  it('follows daylight saving time and half-hour offsets', () => {
    jest.setSystemTime(new Date('2026-07-01T00:00:00Z'));
    expect(toGeoIp('8.8.8.8', GOOGLE)).toMatchObject({ offset: -25200 });

    const delhi = { city: { location: { latitude: 28.6, longitude: 77.2 } }, asn: null } as unknown as GeoRecords;
    expect(toGeoIp('1.1.1.1', delhi)).toMatchObject({ timezone: 'Asia/Kolkata', offset: 19800 });
  });

  it('answers with the network alone, or the place alone', () => {
    expect(toGeoIp('1.1.1.1', { ...GOOGLE, city: null })).toMatchObject({
      status: 'success',
      countryCode: '',
      timezone: '',
      offset: 0,
      as: 'AS15169 Google LLC',
    });
    expect(toGeoIp('1.1.1.1', { ...GOOGLE, asn: null })).toMatchObject({
      status: 'success',
      countryCode: 'US',
      as: '',
      isp: '',
    });
  });

  it('leaves the time zone empty for impossible coordinates', () => {
    const broken = { city: { location: { latitude: 999, longitude: 0 } }, asn: null } as unknown as GeoRecords;

    expect(toGeoIp('1.1.1.1', broken)).toMatchObject({ timezone: '', offset: 0 });
  });

  it('reports an address neither database knows', () => {
    expect(toGeoIp('10.0.0.1', NOTHING)).toEqual({ error: 'IP not found' });
  });
});

describe('GeoIpService', () => {
  const lookup = jest.fn<Promise<GeoRecords[]>, [string[]]>();
  const service = new GeoIpService({ lookup } as unknown as GeoDatabase);

  beforeAll(() => {
    Logger.overrideLogger(false);
  });
  afterAll(() => {
    Logger.overrideLogger(['log', 'error', 'warn']);
  });
  beforeEach(() => {
    lookup.mockReset();
  });

  describe.each(['lookupBatch', 'getGeoIp'] as const)('%s', (method) => {
    it('returns one entry per address, in the same order', async () => {
      lookup.mockResolvedValue([NOTHING, GOOGLE]);

      const entries = await service[method](['10.0.0.1', '8.8.8.8']);

      expect(lookup).toHaveBeenCalledWith(['10.0.0.1', '8.8.8.8']);
      expect(entries).toEqual([
        { error: 'IP not found' },
        expect.objectContaining({ query: '8.8.8.8', countryCode: 'US' }),
      ]);
    });

    it('does not touch the database for no addresses', async () => {
      await expect(service[method]([])).resolves.toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each([
      ['a hostname', 'example.com'],
      ['a path', '8.8.8.8/../admin'],
      ['a CIDR', '10.0.0.0/8'],
      ['a zone id', 'fe80::1%eth0'],
      ['a comma list', '8.8.8.8,1.1.1.1'],
      ['an empty string', ''],
    ])('refuses %s without a lookup', async (_label, value) => {
      await expect(service[method](['8.8.8.8', value])).rejects.toBeInstanceOf(InvalidInputError);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('passes on that the databases are unavailable', async () => {
      lookup.mockRejectedValue(new GeoProviderUnavailableError('Geo IP databases unavailable'));

      await expect(service[method](['8.8.8.8'])).rejects.toBeInstanceOf(GeoProviderUnavailableError);
    });
  });
});
