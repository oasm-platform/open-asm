import { Logger } from '@nestjs/common';
import type { GeoLocation } from './domain/geo-location';
import {
  IpGeolocation,
  IpGeolocationStatus,
  type IpGeolocationState,
} from './domain/ip-geolocation';
import type { GeoLookupProvider, GeoLookupResult, IpGeolocationRepository } from './domain/ports';
import { CLAIM_LEASE_MS } from './domain/refresh-policy';
import { IpGeolocationService } from './ip-geolocation.service';

type Env = Record<string, string | undefined>;

const NOW = new Date();
const pendingState = (ip: string): IpGeolocationState => IpGeolocation.pending(ip, NOW).state;

const locationIn = (countryCode: string): GeoLocation => ({
  countryCode,
  countryName: countryCode,
  continentCode: 'AS',
  regionName: null,
  city: null,
  asn: null,
  asOrg: null,
  isp: null,
});
const found = (countryCode: string): GeoLookupResult => ({ kind: 'found', location: locationIn(countryCode) });
const REFRESH_CONTEXT = { now: NOW, random: () => 0, policy: { refreshDays: 15, jitterHours: 24 } };
/** A row already resolved to `countryCode`. */
const resolvedState = (ip: string, countryCode: string): IpGeolocationState => {
  const geo = IpGeolocation.pending(ip, NOW);
  geo.applyResolved(locationIn(countryCode), 'dbip-lite', REFRESH_CONTEXT);
  return geo.state;
};
const TRANSIENT: GeoLookupResult = { kind: 'transient_error', reason: 'down' };

function setup(env: Env = {}) {
  const repo = {
    insertPending: jest.fn().mockResolvedValue(0),
    claimDue: jest.fn().mockResolvedValue([]),
    // One row written per state, as a repository does when no lease was lost
    saveOutcomes: jest.fn((states: unknown[]) => Promise.resolve(states.length)),
    discoverMissing: jest.fn().mockResolvedValue({ created: 0, scanned: 0, cursor: null }),
    deleteOrphans: jest.fn().mockResolvedValue(0),
    hasDue: jest.fn().mockResolvedValue(false),
  } satisfies Record<keyof IpGeolocationRepository, jest.Mock>;
  const provider = { source: 'dbip-lite', lookup: jest.fn() } satisfies {
    source: string;
    lookup: jest.Mock;
  } & GeoLookupProvider;
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const config = { get: jest.fn((key: string) => env[key]) };
  const service = new IpGeolocationService(repo, provider, queue as never, config as never);
  return { service, repo, provider, queue };
}

/** Saved states of the n-th saveOutcomes call, by ip. */
const saved = (repo: { saveOutcomes: jest.Mock }, call = 0) =>
  Object.fromEntries(
    (repo.saveOutcomes.mock.calls[call][0] as IpGeolocationState[]).map((s) => [s.ip, s]),
  );

describe('IpGeolocationService', () => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });
  afterAll(() => {
    Logger.overrideLogger(['log', 'error', 'warn']);
  });

  describe('requestLookup', () => {
    it('creates pending rows for the valid, deduplicated, canonical addresses and wakes the queue', async () => {
      const { service, repo, queue } = setup();

      await service.requestLookup([
        '8.8.8.8',
        '8.8.8.8',
        '2606:4700:0:0:0:0:0:1111',
        '::ffff:1.1.1.1',
        'not-an-ip',
        'fe80::1%eth0',
        '',
      ]);

      expect(repo.insertPending).toHaveBeenCalledTimes(1);
      // The mapped form stays IPv6, exactly as an observation stores it, or the two never join
      expect(repo.insertPending).toHaveBeenCalledWith(['8.8.8.8', '2606:4700::1111', '::ffff:101:101']);
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add).toHaveBeenCalledWith(
        'drain',
        {},
        expect.objectContaining({
          deduplication: { id: 'ip-geo-drain', ttl: 2000 },
          delay: 2000,
        }),
      );
    });

    it('closes the deduplication window when the job becomes runnable, so no kick is lost', async () => {
      const { service, queue } = setup();

      await service.requestLookup(['8.8.8.8']);

      // A kick dropped inside the window is seen by the job that has not started yet;
      // a window longer than the delay would drop kicks that arrive after it started
      const options = queue.add.mock.calls[0][2] as { delay: number; deduplication: { ttl: number } };
      expect(options.deduplication.ttl).toBeLessThanOrEqual(options.delay);
    });

    it('records one row for the spellings of an IPv4-mapped address, keyed by the observed IPv6 value', async () => {
      const { service, repo } = setup();

      await service.requestLookup(['::ffff:8.8.8.8', '::FFFF:808:808', '0:0:0:0:0:ffff:8.8.8.8']);

      expect(repo.insertPending).toHaveBeenCalledWith(['::ffff:808:808']);
    });

    it('also records private addresses: they are classified when the queue drains', async () => {
      const { service, repo } = setup();

      await service.requestLookup(['10.0.0.1', '8.8.8.8']);

      expect(repo.insertPending).toHaveBeenCalledWith(['10.0.0.1', '8.8.8.8']);
    });

    it.each([[[]], [['nope', 'also-not-an-ip']]])('does nothing for %j', async (ips) => {
      const { service, repo, queue } = setup();

      await service.requestLookup(ips);

      expect(repo.insertPending).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('does nothing when the enrichment is switched off', async () => {
      const { service, repo, queue } = setup({ GEOIP_ENRICHMENT_ENABLED: 'false' });

      await service.requestLookup(['8.8.8.8']);

      expect(repo.insertPending).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('lets a storage failure reach the caller and does not wake the queue', async () => {
      const { service, repo, queue } = setup();
      repo.insertPending.mockRejectedValue(new Error('db down'));

      await expect(service.requestLookup(['8.8.8.8'])).rejects.toThrow('db down');
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('refreshDue', () => {
    it('does nothing when the enrichment is switched off', async () => {
      const { service, repo } = setup({ GEOIP_ENRICHMENT_ENABLED: 'false' });

      const stats = await service.refreshDue();

      expect(repo.claimDue).not.toHaveBeenCalled();
      expect(stats).toEqual({ claimed: 0, resolved: 0, notFound: 0, nonPublic: 0, failed: 0, changed: 0 });
    });

    it('claims a batch with the lease, looks up the public addresses and saves every outcome', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue
        .mockResolvedValueOnce([pendingState('8.8.8.8'), pendingState('9.9.9.9'), pendingState('1.1.1.1')])
        .mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('US'), { kind: 'not_found' }, found('AU')]);

      const stats = await service.refreshDue();

      expect(repo.claimDue).toHaveBeenNthCalledWith(1, 100, CLAIM_LEASE_MS);
      expect(provider.lookup).toHaveBeenCalledWith(['8.8.8.8', '9.9.9.9', '1.1.1.1']);
      const byIp = saved(repo);
      expect(byIp['8.8.8.8']).toMatchObject({
        status: IpGeolocationStatus.RESOLVED,
        source: 'dbip-lite',
        location: { countryCode: 'US' },
        failureCount: 0,
      });
      expect(byIp['9.9.9.9']).toMatchObject({ status: IpGeolocationStatus.NOT_FOUND });
      expect(byIp['1.1.1.1']).toMatchObject({ status: IpGeolocationStatus.RESOLVED });
      expect(stats).toEqual({ claimed: 3, resolved: 2, notFound: 1, nonPublic: 0, failed: 0, changed: 3 });
    });

    it('never sends a non-public address to the provider', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue
        .mockResolvedValueOnce([pendingState('10.0.0.1'), pendingState('8.8.8.8'), pendingState('192.0.2.5')])
        .mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('US')]);

      const stats = await service.refreshDue();

      expect(provider.lookup).toHaveBeenCalledWith(['8.8.8.8']);
      const byIp = saved(repo);
      expect(byIp['10.0.0.1']).toMatchObject({ status: IpGeolocationStatus.NON_PUBLIC, location: { countryCode: null } });
      expect(byIp['192.0.2.5']).toMatchObject({ status: IpGeolocationStatus.NON_PUBLIC });
      expect(stats).toMatchObject({ claimed: 3, resolved: 1, nonPublic: 2 });
    });

    it('does not call the provider for a batch of non-public addresses only, and keeps going', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue
        .mockResolvedValueOnce([pendingState('10.0.0.1')])
        .mockResolvedValueOnce([pendingState('8.8.8.8')])
        .mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('US')]);

      const stats = await service.refreshDue();

      expect(provider.lookup).toHaveBeenCalledTimes(1);
      expect(stats).toMatchObject({ claimed: 2, nonPublic: 1, resolved: 1 });
    });

    it('keeps old values and counts a failure when the provider cannot answer for one address', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue
        .mockResolvedValueOnce([resolvedState('8.8.8.8', 'US'), pendingState('1.1.1.1')])
        .mockResolvedValue([]);
      provider.lookup.mockResolvedValue([TRANSIENT, found('AU')]);

      const stats = await service.refreshDue();

      const byIp = saved(repo);
      expect(byIp['8.8.8.8']).toMatchObject({
        status: IpGeolocationStatus.RESOLVED,
        location: { countryCode: 'US' },
        failureCount: 1,
        lastError: 'down',
      });
      expect(stats).toMatchObject({ claimed: 2, failed: 1, resolved: 1 });
    });

    it('counts a change only when the stored values differ', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue.mockResolvedValueOnce([resolvedState('8.8.8.8', 'US')]).mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('US')]);

      const stats = await service.refreshDue();

      expect(stats).toMatchObject({ claimed: 1, resolved: 1, changed: 0 });
    });

    it('stops the run when every lookup of a batch failed, leaving the rest for later', async () => {
      const { service, repo, provider, queue } = setup();
      repo.claimDue.mockResolvedValue([pendingState('8.8.8.8'), pendingState('1.1.1.1')]);
      provider.lookup.mockResolvedValue([TRANSIENT, TRANSIENT]);
      repo.hasDue.mockResolvedValue(true);

      const stats = await service.refreshDue();

      expect(repo.claimDue).toHaveBeenCalledTimes(1);
      expect(repo.saveOutcomes).toHaveBeenCalledTimes(1);
      expect(stats).toMatchObject({ claimed: 2, failed: 2 });
      // Hammering a service that is down would only repeat the failures
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('goes on when only some lookups of a batch failed', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue
        .mockResolvedValueOnce([pendingState('8.8.8.8'), pendingState('1.1.1.1')])
        .mockResolvedValueOnce([pendingState('9.9.9.9')])
        .mockResolvedValue([]);
      provider.lookup
        .mockResolvedValueOnce([TRANSIENT, found('AU')])
        .mockResolvedValueOnce([found('US')]);

      const stats = await service.refreshDue();

      expect(repo.claimDue).toHaveBeenCalledTimes(3);
      expect(stats).toMatchObject({ claimed: 3, failed: 1, resolved: 2 });
    });

    it('treats a provider that throws, or answers with the wrong count, as a transient failure', async () => {
      const throwing = setup();
      throwing.repo.claimDue.mockResolvedValue([pendingState('8.8.8.8')]);
      throwing.provider.lookup.mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:4360'));
      const throwingStats = await throwing.service.refreshDue();
      expect(throwingStats).toMatchObject({ claimed: 1, failed: 1 });
      expect(throwing.repo.claimDue).toHaveBeenCalledTimes(1);
      // Only a fixed reason is stored, never the text of the error
      expect(saved(throwing.repo)['8.8.8.8']).toMatchObject({ lastError: 'unavailable' });

      const short = setup();
      short.repo.claimDue.mockResolvedValue([pendingState('8.8.8.8'), pendingState('1.1.1.1')]);
      short.provider.lookup.mockResolvedValue([found('US')]);
      const shortStats = await short.service.refreshDue();
      expect(shortStats).toMatchObject({ claimed: 2, failed: 2, resolved: 0 });
      expect(saved(short.repo)['8.8.8.8']).toMatchObject({ lastError: 'invalid response' });
    });

    it('stops at GEOIP_MAX_LOOKUPS_PER_RUN, shrinking the last batch, and wakes the queue if rows remain', async () => {
      const { service, repo, provider, queue } = setup({
        GEOIP_MAX_LOOKUPS_PER_RUN: '250',
        GEOIP_BATCH_SIZE: '100',
      });
      repo.claimDue.mockImplementation((limit: number) =>
        Promise.resolve(Array.from({ length: limit }, (_, i) => pendingState(`8.8.${limit}.${i + 1}`))),
      );
      provider.lookup.mockImplementation((ips: string[]) => Promise.resolve(ips.map(() => found('US'))));
      repo.hasDue.mockResolvedValue(true);

      const stats = await service.refreshDue();

      expect((repo.claimDue.mock.calls as Array<[number]>).map(([limit]) => limit)).toEqual([100, 100, 50]);
      expect(stats.claimed).toBe(250);
      expect(queue.add).toHaveBeenCalledWith('drain', {}, expect.objectContaining({ deduplication: expect.anything() }));
    });

    it('does not wake the queue when nothing is left due', async () => {
      const { service, repo, provider, queue } = setup();
      repo.claimDue.mockResolvedValueOnce([pendingState('8.8.8.8')]).mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('US')]);
      repo.hasDue.mockResolvedValue(false);

      await service.refreshDue();

      expect(queue.add).not.toHaveBeenCalled();
    });

    it('does nothing more when there are no due rows', async () => {
      const { service, repo, provider, queue } = setup();

      const stats = await service.refreshDue();

      expect(provider.lookup).not.toHaveBeenCalled();
      expect(repo.saveOutcomes).not.toHaveBeenCalled();
      expect(repo.hasDue).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
      expect(stats.claimed).toBe(0);
    });

    it('uses GEOIP_BATCH_SIZE for the claim size', async () => {
      const { service, repo } = setup({ GEOIP_BATCH_SIZE: '25' });

      await service.refreshDue();

      expect(repo.claimDue).toHaveBeenCalledWith(25, CLAIM_LEASE_MS);
    });

    it('warns when a stale worker lost its lease and some outcomes were not written', async () => {
      const { service, repo, provider } = setup();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      repo.claimDue.mockResolvedValueOnce([pendingState('8.8.8.8'), pendingState('1.1.1.1')]).mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('US'), found('AU')]);
      repo.saveOutcomes.mockResolvedValue(1);

      await service.refreshDue();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 of 2'));
      warn.mockRestore();
    });

    it('normalizes the address it sends: an IPv4-mapped row is looked up as plain IPv4', async () => {
      const { service, repo, provider } = setup();
      repo.claimDue.mockResolvedValueOnce([pendingState('::ffff:1.1.1.1')]).mockResolvedValue([]);
      provider.lookup.mockResolvedValue([found('AU')]);

      await service.refreshDue();

      expect(provider.lookup).toHaveBeenCalledWith(['1.1.1.1']);
      // The row keeps the key it has in the table
      expect(saved(repo)['::ffff:1.1.1.1']).toMatchObject({ status: IpGeolocationStatus.RESOLVED });
    });
  });

  describe('kickIfDue', () => {
    it('wakes the queue when a row is due', async () => {
      const { service, repo, queue } = setup();
      repo.hasDue.mockResolvedValue(true);

      await expect(service.kickIfDue()).resolves.toBe(true);
      expect(queue.add).toHaveBeenCalledTimes(1);
    });

    it('leaves the queue alone when nothing is due or the enrichment is off', async () => {
      const idle = setup();
      await expect(idle.service.kickIfDue()).resolves.toBe(false);
      expect(idle.queue.add).not.toHaveBeenCalled();

      const off = setup({ GEOIP_ENRICHMENT_ENABLED: 'false' });
      off.repo.hasDue.mockResolvedValue(true);
      await expect(off.service.kickIfDue()).resolves.toBe(false);
      expect(off.repo.hasDue).not.toHaveBeenCalled();
    });
  });

  describe('discoverMissing', () => {
    const window = (created: number, scanned: number, cursor: string | null) => ({ created, scanned, cursor });

    it('adds pending rows for observed addresses without one', async () => {
      const { service, repo } = setup();
      repo.discoverMissing.mockResolvedValue(window(7, 5, null));

      await expect(service.discoverMissing(100_000)).resolves.toBe(7);
      expect(repo.discoverMissing).toHaveBeenCalledWith(null, 20_000);
    });

    it('walks the observations window by window until its row budget is spent', async () => {
      const { service, repo } = setup();
      repo.discoverMissing
        .mockResolvedValueOnce(window(2, 20_000, '10.0.0.9'))
        .mockResolvedValueOnce(window(1, 20_000, '10.0.1.9'));

      await expect(service.discoverMissing(40_000)).resolves.toBe(3);

      expect(repo.discoverMissing.mock.calls).toEqual([
        [null, 20_000],
        ['10.0.0.9', 20_000],
      ]);
    });

    it('shrinks the last window to the rest of the budget', async () => {
      const { service, repo } = setup();
      repo.discoverMissing
        .mockResolvedValueOnce(window(0, 20_000, '10.0.0.9'))
        .mockResolvedValueOnce(window(0, 10_000, '10.0.1.9'));

      await service.discoverMissing(30_000);

      expect((repo.discoverMissing.mock.calls as Array<[string | null, number]>).map(([, rows]) => rows)).toEqual([
        20_000,
        10_000,
      ]);
    });

    it('resumes where the previous run stopped, so every observation is reached over several runs', async () => {
      const { service, repo } = setup();
      repo.discoverMissing
        .mockResolvedValueOnce(window(0, 20_000, '10.0.0.9'))
        .mockResolvedValueOnce(window(4, 20_000, '10.0.1.9'));

      await service.discoverMissing(20_000);
      await service.discoverMissing(20_000);

      expect(repo.discoverMissing.mock.calls).toEqual([
        [null, 20_000],
        ['10.0.0.9', 20_000],
      ]);
    });

    it('stops at the end of the table and starts over from the beginning on the next run', async () => {
      const { service, repo } = setup();
      repo.discoverMissing
        .mockResolvedValueOnce(window(1, 3_000, null))
        .mockResolvedValueOnce(window(0, 3_000, null));

      await expect(service.discoverMissing(500_000)).resolves.toBe(1);
      expect(repo.discoverMissing).toHaveBeenCalledTimes(1);

      await service.discoverMissing(500_000);
      expect(repo.discoverMissing).toHaveBeenLastCalledWith(null, 20_000);
    });

    it('does nothing when the enrichment is off', async () => {
      const { service, repo } = setup({ GEOIP_ENRICHMENT_ENABLED: 'false' });

      await expect(service.discoverMissing(100_000)).resolves.toBe(0);
      expect(repo.discoverMissing).not.toHaveBeenCalled();
    });

    it('keeps its place when a window fails, and tries that window again next run', async () => {
      const { service, repo } = setup();
      repo.discoverMissing
        .mockResolvedValueOnce(window(0, 20_000, '10.0.0.9'))
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce(window(0, 20_000, '10.0.1.9'));

      await expect(service.discoverMissing(40_000)).rejects.toThrow('db down');
      await service.discoverMissing(20_000);

      expect((repo.discoverMissing.mock.calls as Array<[string | null, number]>).map(([after]) => after)).toEqual([
        null,
        '10.0.0.9',
        '10.0.0.9',
      ]);
    });
  });

  describe('pruneOrphans', () => {
    it('deletes batch after batch until one comes back short', async () => {
      const { service, repo } = setup();
      repo.deleteOrphans.mockResolvedValueOnce(1000).mockResolvedValueOnce(1000).mockResolvedValueOnce(300);

      await expect(service.pruneOrphans(1000, 50)).resolves.toBe(2300);
      expect(repo.deleteOrphans).toHaveBeenCalledTimes(3);
      expect(repo.deleteOrphans).toHaveBeenCalledWith(1000);
    });

    it('stops after the maximum number of batches; the next run continues', async () => {
      const { service, repo } = setup();
      repo.deleteOrphans.mockResolvedValue(1000);

      await expect(service.pruneOrphans(1000, 3)).resolves.toBe(3000);
      expect(repo.deleteOrphans).toHaveBeenCalledTimes(3);
    });
  });

  it('reports whether the enrichment is enabled', () => {
    expect(setup().service.isEnabled()).toBe(true);
    expect(setup({ GEOIP_ENRICHMENT_ENABLED: 'false' }).service.isEnabled()).toBe(false);
  });
});
