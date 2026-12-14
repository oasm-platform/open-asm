import { InvalidInputError } from '@/common/errors/domain.errors';
import { Logger } from '@nestjs/common';
import { AxiosError } from 'axios';
import { of, throwError } from 'rxjs';
import { GeoProviderUnavailableError } from './geo-ip.errors';
import { GeoIpService } from './geo-ip.service';

type Env = Record<string, string | undefined>;

function build(env: Env = {}, get: jest.Mock = jest.fn(() => of({ data: [] }))) {
  const defaults: { baseURL?: string; timeout?: number } = {};
  const http = { axiosRef: { defaults }, get };
  const config = {
    get: jest.fn((key: string) => (key in env ? env[key] : key === 'GEO_IP_URL' ? 'localhost:4360' : undefined)),
  };
  const service = new GeoIpService(config as never, http as never);
  return { service, http, defaults, get };
}

const entry = (ip: string) => ({ query: ip, status: 'success', countryCode: 'US' });

describe('GeoIpService', () => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });
  afterAll(() => {
    Logger.overrideLogger(['log', 'error', 'warn']);
  });

  describe('construction', () => {
    it('refuses to start without GEO_IP_URL', () => {
      const http = { axiosRef: { defaults: {} }, get: jest.fn() };
      const config = { get: jest.fn() };

      expect(() => new GeoIpService(config as never, http as never)).toThrow('GEO_IP_URL');
    });

    it('leaves the shared axios defaults alone: other modules use the same HttpService', () => {
      const { defaults } = build();

      expect(defaults).toEqual({});
    });

    it('configures every request of its own: base URL, timeout, no redirects, size caps', async () => {
      const get = jest.fn(() => of({ data: [entry('8.8.8.8')] }));
      const { service } = build({}, get);
      get.mockClear();

      await service.lookupBatch(['8.8.8.8']);

      expect(get).toHaveBeenCalledWith('/bulk/8.8.8.8', {
        baseURL: 'http://localhost:4360',
        timeout: 5000,
        maxRedirects: 0,
        maxContentLength: 1_000_000,
        maxBodyLength: 1_000_000,
      });
    });

    it('reads the timeout from GEO_IP_TIMEOUT_MS and ignores a bad value', async () => {
      const timeoutOf = async (env: Env) => {
        const get = jest.fn(() => of({ data: [entry('8.8.8.8')] }));
        const { service } = build(env, get);
        get.mockClear();
        await service.lookupBatch(['8.8.8.8']);
        return (get.mock.calls[0] as unknown as [string, { timeout: number }])[1].timeout;
      };

      await expect(timeoutOf({ GEO_IP_URL: 'geo:1', GEO_IP_TIMEOUT_MS: '1500' })).resolves.toBe(1500);
      await expect(timeoutOf({ GEO_IP_URL: 'geo:1', GEO_IP_TIMEOUT_MS: 'soon' })).resolves.toBe(5000);
    });

    it('does not reject when the start-up connection test fails', async () => {
      const get = jest.fn(() => throwError(() => new Error('ECONNREFUSED')));
      const { service } = build({}, get);

      // The constructor fires the test without awaiting it: it must settle quietly
      await expect(
        (service as unknown as { testConnection(): Promise<void> }).testConnection(),
      ).resolves.toBeUndefined();
    });
  });

  describe('getGeoIp (existing callers)', () => {
    const OPTIONS = {
      baseURL: 'http://localhost:4360',
      timeout: 5000,
      maxRedirects: 0,
      maxContentLength: 1_000_000,
      maxBodyLength: 1_000_000,
    };

    it('returns the service answer for the joined addresses', async () => {
      const get = jest.fn(() => of({ data: [entry('8.8.8.8'), entry('1.1.1.1')] }));
      const { service } = build({}, get);
      get.mockClear();

      const result = await service.getGeoIp(['8.8.8.8', '1.1.1.1']);

      expect(get).toHaveBeenCalledWith('/bulk/8.8.8.8,1.1.1.1', OPTIONS);
      expect(result).toHaveLength(2);
    });

    it.each([
      ['a hostname', 'example.com'],
      ['a path', '8.8.8.8/../admin'],
      ['a comma list', '8.8.8.8,1.1.1.1'],
      ['an encoded value', '8.8.8.8%2C1.1.1.1'],
      ['a query string', '8.8.8.8?x=1'],
    ])('refuses %s without sending anything, like lookupBatch', async (_label, value) => {
      const { service, get } = build();
      get.mockClear();

      await expect(service.getGeoIp(['8.8.8.8', value])).rejects.toBeInstanceOf(InvalidInputError);
      expect(get).not.toHaveBeenCalled();
    });

    it('fails with a typed error and a message that names no host, port or axios text', async () => {
      const get = jest.fn(() =>
        throwError(() => new AxiosError('connect ECONNREFUSED 10.1.2.3:4360', 'ECONNREFUSED')),
      );
      const { service } = build({}, get);

      const error = await service.getGeoIp(['8.8.8.8']).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GeoProviderUnavailableError);
      expect((error as Error).message).not.toMatch(/ECONNREFUSED|10\.1\.2\.3|4360/);
    });
  });

  describe('lookupBatch', () => {
    it('returns nothing, and sends nothing, for no addresses', async () => {
      const { service, get } = build();
      get.mockClear();

      await expect(service.lookupBatch([])).resolves.toEqual([]);
      expect(get).not.toHaveBeenCalled();
    });

    it.each([
      ['a hostname', 'example.com'],
      ['a path', '8.8.8.8/../admin'],
      ['a CIDR', '10.0.0.0/8'],
      ['a zone id', 'fe80::1%eth0'],
      ['a comma list', '8.8.8.8,1.1.1.1'],
      ['an encoded value', '8.8.8.8%2C1.1.1.1'],
      ['a query string', '8.8.8.8?x=1'],
      ['an empty string', ''],
    ])('refuses %s without sending anything', async (_label, value) => {
      const { service, get } = build();
      get.mockClear();

      await expect(service.lookupBatch(['8.8.8.8', value])).rejects.toBeInstanceOf(InvalidInputError);
      expect(get).not.toHaveBeenCalled();
    });

    it('asks for the addresses in one request with the timeout', async () => {
      const get = jest.fn(() => of({ data: [entry('8.8.8.8'), entry('1.1.1.1')] }));
      const { service } = build({}, get);
      get.mockClear();

      const raw = await service.lookupBatch(['8.8.8.8', '1.1.1.1']);

      expect(get).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledWith(
        '/bulk/8.8.8.8,1.1.1.1',
        expect.objectContaining({ timeout: 5000, baseURL: 'http://localhost:4360' }),
      );
      expect(raw).toEqual([entry('8.8.8.8'), entry('1.1.1.1')]);
    });

    it('sends IPv6 literals as they are: the geo-ip service does not decode the path', async () => {
      const get = jest.fn(() => of({ data: [entry('2606:4700::1111')] }));
      const { service } = build({}, get);
      get.mockClear();

      await service.lookupBatch(['2606:4700::1111']);

      expect(get).toHaveBeenCalledWith('/bulk/2606:4700::1111', expect.objectContaining({ timeout: 5000 }));
    });

    it('splits the addresses into batches of GEOIP_BATCH_SIZE and keeps their order', async () => {
      const get = jest.fn((url: string) =>
        of({ data: url.replace('/bulk/', '').split(',').map(entry) }),
      );
      const { service } = build({ GEO_IP_URL: 'geo:1', GEOIP_BATCH_SIZE: '2' }, get);
      get.mockClear();
      const ips = ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4', '5.5.5.5'];

      const raw = await service.lookupBatch(ips);

      expect(get.mock.calls.map(([url]) => url)).toEqual([
        '/bulk/1.1.1.1,2.2.2.2',
        '/bulk/3.3.3.3,4.4.4.4',
        '/bulk/5.5.5.5',
      ]);
      expect(raw).toEqual(ips.map(entry));
    });

    it('fills the slots of a malformed batch with an error entry so positions stay aligned', async () => {
      const get = jest
        .fn()
        .mockReturnValueOnce(of({ data: [entry('1.1.1.1'), entry('2.2.2.2')] }))
        .mockReturnValueOnce(of({ data: { error: 'GeoIP databases not fully loaded' } }))
        .mockReturnValueOnce(of({ data: [entry('5.5.5.5'), entry('6.6.6.6')] })); // wrong length
      const { service } = build({ GEO_IP_URL: 'geo:1', GEOIP_BATCH_SIZE: '2' }, jest.fn(() => of({ data: [] })));
      service['httpService'].get = get;
      const ips = ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4', '5.5.5.5'];

      const raw = await service.lookupBatch(ips);

      expect(raw).toHaveLength(5);
      expect(raw[0]).toEqual(entry('1.1.1.1'));
      expect(raw[2]).toEqual({ error: 'Malformed geo response' });
      expect(raw[3]).toEqual({ error: 'Malformed geo response' });
      expect(raw[4]).toEqual({ error: 'Malformed geo response' });
    });

    it.each([
      ['a network error', () => new AxiosError('connect ECONNREFUSED 10.1.2.3:4360', 'ECONNREFUSED'), 'unavailable'],
      ['a timeout', () => new AxiosError('timeout of 5000ms exceeded', 'ECONNABORTED'), 'timeout'],
      ['a socket timeout', () => new AxiosError('connect ETIMEDOUT 10.1.2.3:4360', 'ETIMEDOUT'), 'timeout'],
      [
        'a 5xx answer',
        () =>
          new AxiosError('Request failed with status code 503', 'ERR_BAD_RESPONSE', undefined, undefined, {
            status: 503,
          } as never),
        'unavailable',
      ],
      ['a redirect', () => new AxiosError('Maximum number of redirects exceeded', 'ERR_FR_TOO_MANY_REDIRECTS'), 'unavailable'],
      ['any other failure', () => new Error('socket hang up'), 'unavailable'],
    ])('fails with GeoProviderUnavailableError on %s, with a generic message', async (_label, makeError, reason) => {
      const get = jest.fn(() => throwError(makeError));
      const { service } = build({}, get);

      const error = await service.lookupBatch(['8.8.8.8']).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GeoProviderUnavailableError);
      expect(error).not.toBeInstanceOf(InvalidInputError);
      expect((error as GeoProviderUnavailableError).reason).toBe(reason);
      // What a caller may show to a client: no host, port or library text
      expect((error as Error).message).not.toMatch(/10\.1\.2\.3|4360|ECONN|ETIMEDOUT|socket|axios|status code/i);
    });

    it('keeps the answers of the batches that worked when one batch fails', async () => {
      const get = jest
        .fn()
        .mockReturnValueOnce(of({ data: [entry('1.1.1.1'), entry('2.2.2.2')] }))
        .mockReturnValueOnce(throwError(() => new AxiosError('timeout of 5000ms exceeded', 'ECONNABORTED')))
        .mockReturnValueOnce(of({ data: [entry('5.5.5.5')] }));
      const { service } = build({ GEO_IP_URL: 'geo:1', GEOIP_BATCH_SIZE: '2' });
      service['httpService'].get = get;
      const ips = ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4', '5.5.5.5'];

      const raw = await service.lookupBatch(ips);

      expect(raw).toHaveLength(5);
      expect(raw[0]).toEqual(entry('1.1.1.1'));
      expect(raw[1]).toEqual(entry('2.2.2.2'));
      expect(raw[2]).toEqual({ error: 'timeout' });
      expect(raw[3]).toEqual({ error: 'timeout' });
      expect(raw[4]).toEqual(entry('5.5.5.5'));
    });

    it('fails as a whole only when every batch failed', async () => {
      const get = jest.fn(() => throwError(() => new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED')));
      const { service } = build({ GEO_IP_URL: 'geo:1', GEOIP_BATCH_SIZE: '2' });
      service['httpService'].get = get;

      await expect(service.lookupBatch(['1.1.1.1', '2.2.2.2', '3.3.3.3'])).rejects.toBeInstanceOf(
        GeoProviderUnavailableError,
      );
      expect(get).toHaveBeenCalledTimes(2);
    });
  });
});
