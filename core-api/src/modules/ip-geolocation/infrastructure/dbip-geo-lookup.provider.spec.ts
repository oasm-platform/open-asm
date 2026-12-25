import { GeoProviderUnavailableError } from '@/services/geo-ip/geo-ip.errors';
import { DbipGeoLookupProvider } from './dbip-geo-lookup.provider';

describe('DbipGeoLookupProvider', () => {
  let lookupBatch: jest.Mock;
  let provider: DbipGeoLookupProvider;

  beforeEach(() => {
    lookupBatch = jest.fn();
    provider = new DbipGeoLookupProvider({ lookupBatch });
  });

  it('identifies its data as DB-IP Lite', () => {
    expect(provider.source).toBe('dbip-lite');
  });

  it('parses the raw answer and keeps the order of the addresses', async () => {
    lookupBatch.mockResolvedValue([
      { error: 'IP not found' },
      { query: '1.1.1.1', status: 'success', countryCode: 'AU', country: 'Australia', as: 'AS13335 Cloudflare' },
    ]);

    const results = await provider.lookup(['9.9.9.9', '1.1.1.1']);

    expect(lookupBatch).toHaveBeenCalledWith(['9.9.9.9', '1.1.1.1']);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ kind: 'not_found' });
    expect(results[1]).toMatchObject({ kind: 'found', location: { countryCode: 'AU', asn: 13335 } });
  });

  it('does not call the service for no addresses', async () => {
    await expect(provider.lookup([])).resolves.toEqual([]);
    expect(lookupBatch).not.toHaveBeenCalled();
  });

  it('reports a failed call as transient for every address instead of rejecting', async () => {
    lookupBatch.mockRejectedValue(new GeoProviderUnavailableError('Geo IP databases unavailable'));

    const results = await provider.lookup(['8.8.8.8', '1.1.1.1']);

    expect(results).toEqual([
      { kind: 'transient_error', reason: 'unavailable' },
      { kind: 'transient_error', reason: 'unavailable' },
    ]);
  });

  it('never stores the text of an unexpected error: it becomes a fixed reason', async () => {
    lookupBatch.mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:4360'));

    const results = await provider.lookup(['8.8.8.8']);

    expect(results).toEqual([{ kind: 'transient_error', reason: 'unavailable' }]);
  });

  it('answers not_found for a value that is not an IP literal, so it is never retried, and looks up the rest', async () => {
    lookupBatch.mockResolvedValue([
      { query: '1.1.1.1', status: 'success', countryCode: 'AU', country: 'Australia', as: 'AS13335 Cloudflare' },
    ]);

    const results = await provider.lookup(['nope', '1.1.1.1', 'fe80::1%eth0', '8.8.8.8/32']);

    expect(lookupBatch).toHaveBeenCalledWith(['1.1.1.1']);
    expect(results.map((r) => r.kind)).toEqual(['not_found', 'found', 'not_found', 'not_found']);
  });

  it('does not call the service when no value is an IP literal', async () => {
    const results = await provider.lookup(['nope']);

    expect(results).toEqual([{ kind: 'not_found' }]);
    expect(lookupBatch).not.toHaveBeenCalled();
  });

  it('turns a malformed answer into transient errors', async () => {
    lookupBatch.mockResolvedValue({ error: 'GeoIP databases not fully loaded' });

    const results = await provider.lookup(['8.8.8.8']);

    expect(results[0].kind).toBe('transient_error');
  });
});
