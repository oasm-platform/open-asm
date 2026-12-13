import { DEFAULT_GEOIP_CONFIG, readGeoIpConfig } from './ip-geolocation.config';

describe('readGeoIpConfig', () => {
  it('uses the defaults when nothing is set', () => {
    expect(readGeoIpConfig({})).toEqual({
      enabled: true,
      refreshDays: 15,
      jitterHours: 24,
      batchSize: 100,
      maxLookupsPerRun: 5000,
      timeoutMs: 5000,
    });
    expect(DEFAULT_GEOIP_CONFIG.refreshDays).toBe(15);
  });

  it('reads valid values', () => {
    expect(
      readGeoIpConfig({
        GEOIP_ENRICHMENT_ENABLED: 'false',
        GEOIP_REFRESH_DAYS: '30',
        GEOIP_REFRESH_JITTER_HOURS: '48',
        GEOIP_BATCH_SIZE: '50',
        GEOIP_MAX_LOOKUPS_PER_RUN: '20000',
        GEO_IP_TIMEOUT_MS: '2500',
      }),
    ).toEqual({
      enabled: false,
      refreshDays: 30,
      jitterHours: 48,
      batchSize: 50,
      maxLookupsPerRun: 20000,
      timeoutMs: 2500,
    });
  });

  it.each([
    ['GEOIP_REFRESH_DAYS', '0', 'refreshDays', 15],
    ['GEOIP_REFRESH_DAYS', '366', 'refreshDays', 15],
    ['GEOIP_REFRESH_DAYS', 'abc', 'refreshDays', 15],
    ['GEOIP_REFRESH_DAYS', '1.5', 'refreshDays', 15],
    ['GEOIP_REFRESH_DAYS', '-3', 'refreshDays', 15],
    ['GEOIP_REFRESH_JITTER_HOURS', '169', 'jitterHours', 24],
    ['GEOIP_REFRESH_JITTER_HOURS', 'x', 'jitterHours', 24],
    ['GEOIP_BATCH_SIZE', '0', 'batchSize', 100],
    ['GEOIP_BATCH_SIZE', '101', 'batchSize', 100],
    ['GEOIP_MAX_LOOKUPS_PER_RUN', '99', 'maxLookupsPerRun', 5000],
    ['GEOIP_MAX_LOOKUPS_PER_RUN', '100001', 'maxLookupsPerRun', 5000],
    ['GEO_IP_TIMEOUT_MS', '499', 'timeoutMs', 5000],
    ['GEO_IP_TIMEOUT_MS', '60001', 'timeoutMs', 5000],
  ])('falls back to the default for %s=%s', (key, value, field, expected) => {
    expect(readGeoIpConfig({ [key]: value })[field as keyof typeof DEFAULT_GEOIP_CONFIG]).toBe(expected);
  });

  it('accepts the range limits', () => {
    expect(readGeoIpConfig({ GEOIP_REFRESH_DAYS: '1' }).refreshDays).toBe(1);
    expect(readGeoIpConfig({ GEOIP_REFRESH_DAYS: '365' }).refreshDays).toBe(365);
    expect(readGeoIpConfig({ GEOIP_REFRESH_JITTER_HOURS: '0' }).jitterHours).toBe(0);
    expect(readGeoIpConfig({ GEOIP_BATCH_SIZE: '100' }).batchSize).toBe(100);
    expect(readGeoIpConfig({ GEOIP_MAX_LOOKUPS_PER_RUN: '100' }).maxLookupsPerRun).toBe(100);
  });

  it('treats an empty or unknown enabled flag as the default (enabled)', () => {
    expect(readGeoIpConfig({ GEOIP_ENRICHMENT_ENABLED: '' }).enabled).toBe(true);
    expect(readGeoIpConfig({ GEOIP_ENRICHMENT_ENABLED: 'TRUE' }).enabled).toBe(true);
    expect(readGeoIpConfig({ GEOIP_ENRICHMENT_ENABLED: 'nope' }).enabled).toBe(true);
  });

  it('keeps the jitter below the refresh period', () => {
    // 1 day = 24 hours: a 24 hour jitter would allow an immediate refresh
    expect(readGeoIpConfig({ GEOIP_REFRESH_DAYS: '1' }).jitterHours).toBe(23);
    expect(readGeoIpConfig({ GEOIP_REFRESH_DAYS: '2', GEOIP_REFRESH_JITTER_HOURS: '168' }).jitterHours).toBe(47);
  });

  it('trims surrounding whitespace', () => {
    expect(readGeoIpConfig({ GEOIP_REFRESH_DAYS: ' 20 ' }).refreshDays).toBe(20);
  });
});
