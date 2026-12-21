import { validateEnv } from './env.schema';

describe('validateEnv', () => {
  it('accepts an environment that sets none of the checked variables', () => {
    expect(() => validateEnv({})).not.toThrow();
  });

  it('accepts well-formed values', () => {
    expect(() =>
      validateEnv({
        PORT: '6276',
        GRPC_PORT: '16276',
        POSTGRES_PORT: '5432',
        POSTGRES_SSL: 'false',
        REDIS_URL: 'redis://:password@localhost:6379/0',
        BASE_URL: 'https://app.example.com',
        TRUSTED_PROXIES: '172.16.0.0/12, 10.0.0.5, ::1',
        AUTH_RATE_LIMIT_DISABLED: 'true',
      }),
    ).not.toThrow();
  });

  it('treats an empty value as unset, like example.env leaves them', () => {
    expect(() =>
      validateEnv({ PORT: '', BASE_URL: '', TRUSTED_PROXIES: '', POSTGRES_SSL: '' }),
    ).not.toThrow();
  });

  it('hands the environment back unchanged', () => {
    const env = { PORT: '6276', OTHER: 'kept', NUMBER_LIKE: '007' };

    expect(validateEnv(env)).toEqual(env);
  });

  it('names every malformed variable in one error', () => {
    const run = () =>
      validateEnv({
        PORT: 'abc',
        GRPC_PORT: '70000',
        REDIS_URL: 'localhost:6379',
        BASE_URL: 'app.example.com',
        POSTGRES_SSL: 'TRUE',
        TRUSTED_PROXIES: '10.0.0.0/8, proxy.internal',
      });

    expect(run).toThrow(/PORT/);
    for (const variable of [
      'GRPC_PORT',
      'REDIS_URL',
      'BASE_URL',
      'POSTGRES_SSL',
      'TRUSTED_PROXIES',
    ]) {
      expect(run).toThrow(variable);
    }
    expect(run).toThrow('proxy.internal');
  });

  describe('GeoIP enrichment settings', () => {
    it('accepts values inside their ranges, limits included', () => {
      expect(() =>
        validateEnv({
          GEOIP_ENRICHMENT_ENABLED: 'false',
          GEOIP_REFRESH_DAYS: '365',
          GEOIP_REFRESH_JITTER_HOURS: '168',
          GEOIP_BATCH_SIZE: '100',
          GEOIP_MAX_LOOKUPS_PER_RUN: '100000',
          GEO_IP_TIMEOUT_MS: '60000',
        }),
      ).not.toThrow();
      expect(() =>
        validateEnv({
          GEOIP_REFRESH_DAYS: '1',
          GEOIP_REFRESH_JITTER_HOURS: '0',
          GEOIP_BATCH_SIZE: '1',
          GEOIP_MAX_LOOKUPS_PER_RUN: '100',
          GEO_IP_TIMEOUT_MS: '500',
        }),
      ).not.toThrow();
    });

    it('treats empty values as unset', () => {
      expect(() =>
        validateEnv({ GEOIP_REFRESH_DAYS: '', GEOIP_ENRICHMENT_ENABLED: '', GEO_IP_TIMEOUT_MS: '' }),
      ).not.toThrow();
    });

    it.each([
      ['GEOIP_ENRICHMENT_ENABLED', 'TRUE'],
      ['GEOIP_ENRICHMENT_ENABLED', 'False'],
      ['GEOIP_ENRICHMENT_ENABLED', '0'],
      ['GEOIP_ENRICHMENT_ENABLED', '1'],
      ['GEOIP_ENRICHMENT_ENABLED', 'yes'],
      ['GEOIP_ENRICHMENT_ENABLED', 'off'],
      ['GEOIP_REFRESH_DAYS', '0'],
      ['GEOIP_REFRESH_DAYS', '366'],
      ['GEOIP_REFRESH_DAYS', '1.5'],
      ['GEOIP_REFRESH_JITTER_HOURS', '169'],
      ['GEOIP_REFRESH_JITTER_HOURS', '-1'],
      ['GEOIP_BATCH_SIZE', '0'],
      ['GEOIP_BATCH_SIZE', '101'],
      ['GEOIP_MAX_LOOKUPS_PER_RUN', '99'],
      ['GEOIP_MAX_LOOKUPS_PER_RUN', '100001'],
      ['GEO_IP_TIMEOUT_MS', '499'],
      ['GEO_IP_TIMEOUT_MS', '60001'],
      ['GEO_IP_TIMEOUT_MS', 'fast'],
    ])('refuses %s=%s', (key, value) => {
      expect(() => validateEnv({ [key]: value })).toThrow(key);
    });

    it('refuses a jitter that is not shorter than the refresh period', () => {
      expect(() => validateEnv({ GEOIP_REFRESH_DAYS: '1', GEOIP_REFRESH_JITTER_HOURS: '24' })).toThrow(
        'GEOIP_REFRESH_JITTER_HOURS',
      );
      // The default period is 15 days
      expect(() => validateEnv({ GEOIP_REFRESH_JITTER_HOURS: '168' })).not.toThrow();
      expect(() => validateEnv({ GEOIP_REFRESH_DAYS: '2', GEOIP_REFRESH_JITTER_HOURS: '47' })).not.toThrow();
    });
  });

  describe('CONNECTOR_IMAGE_REGISTRY', () => {
    it.each(['registry.example.com/oasm/', 'localhost:5000', ''])('accepts %p', (value) => {
      expect(() => validateEnv({ CONNECTOR_IMAGE_REGISTRY: value })).not.toThrow();
    });

    it.each(['https://registry.example.com', 'mirror'])('rejects %s', (value) => {
      expect(() => validateEnv({ CONNECTOR_IMAGE_REGISTRY: value })).toThrow('CONNECTOR_IMAGE_REGISTRY');
    });

    it('names the variable once', () => {
      expect(() => validateEnv({ CONNECTOR_IMAGE_REGISTRY: 'mirror' })).toThrow(
        /- CONNECTOR_IMAGE_REGISTRY: must start with a registry host/,
      );
    });
  });

  describe('LIST_QUERY_TIMEOUT_MS', () => {
    it.each(['1', '15000', '600000'])('accepts %s', (value) => {
      expect(() => validateEnv({ LIST_QUERY_TIMEOUT_MS: value })).not.toThrow();
    });

    it.each(['0', '600001', '15s', '-1'])('rejects %s', (value) => {
      expect(() => validateEnv({ LIST_QUERY_TIMEOUT_MS: value })).toThrow('LIST_QUERY_TIMEOUT_MS');
    });
  });
});
