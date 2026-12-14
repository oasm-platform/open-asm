import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../src/database/database-config';
import {
  IpGeolocation,
  IpGeolocationStatus,
  type RefreshContext,
} from '../src/modules/ip-geolocation/domain/ip-geolocation';
import { TypeOrmIpGeolocationRepository } from '../src/modules/ip-geolocation/infrastructure/typeorm-ip-geolocation.repository';

/**
 * `TypeOrmIpGeolocationRepository` against real Postgres: the claim with
 * `FOR UPDATE SKIP LOCKED`, the lease, the conditional `geoChangedAt`, the
 * windowed backfill and the orphan prune.
 *
 * Uses its own DataSource, not the whole app, so no queue processor or cron
 * can touch the table while a case runs. The e2e database is throwaway (the
 * harness refuses any name not ending in `_test`), so observations left over
 * by a crashed suite are removed: the cases count rows globally.
 */
describe('TypeOrmIpGeolocationRepository (e2e)', () => {
  jest.setTimeout(60_000);

  const LEASE_MS = 10 * 60_000;
  const DAY_MS = 24 * 60 * 60_000;

  let dataSource: DataSource;
  let repo: TypeOrmIpGeolocationRepository;
  let workspaceId: string;
  let assetId: string;

  /** 198.18.0.0/15 (benchmarking range): never a real host, 131k addresses. */
  const ip = (n: number) => `198.18.${(n >> 8) & 255}.${n & 255}`;
  const ips = (from: number, count: number) => Array.from({ length: count }, (_, i) => ip(from + i));

  const ctx = (now = new Date()): RefreshContext => ({
    now,
    random: () => 0,
    policy: { refreshDays: 15, jitterHours: 24 },
  });

  const vn = {
    countryCode: 'VN',
    countryName: 'Vietnam',
    continentCode: 'AS',
    regionName: 'Hanoi',
    city: 'Hanoi',
    asn: 18403,
    asOrg: 'FPT Telecom',
    isp: 'FPT Telecom',
  };

  const observe = (addresses: string[]) =>
    dataSource.query(
      `INSERT INTO ip_observations ("workspaceId", "assetId", ip, source)
       SELECT $1, $2, unnest($3::inet[]), 'dns_a'`,
      [workspaceId, assetId, addresses],
    );

  const unobserve = (addresses: string[]) =>
    dataSource.query(`DELETE FROM ip_observations WHERE ip = ANY($1::inet[])`, [addresses]);

  interface Row {
    ip: string;
    status: string;
    countryCode: string | null;
    city: string | null;
    asn: string | null;
    geoUpdatedAt: Date | null;
    geoChangedAt: Date | null;
    nextRefreshAt: Date;
    failureCount: number;
    lastError: string | null;
    source: string | null;
  }

  const rowOf = async (address: string): Promise<Row | undefined> => {
    const rows: Row[] = await dataSource.query(
      `SELECT host(ip) AS ip, status, "countryCode", city, asn, "geoUpdatedAt", "geoChangedAt",
              "nextRefreshAt", "failureCount", "lastError", source
         FROM ip_geolocations WHERE ip = $1::inet`,
      [address],
    );
    return rows[0];
  };

  const count = async (): Promise<number> => {
    const rows: { n: string }[] = await dataSource.query(`SELECT count(*) AS n FROM ip_geolocations`);
    return Number(rows[0].n);
  };

  /** Makes rows due long ago, in the order given. */
  const makeDue = async (addresses: string[]) => {
    for (const [i, address] of addresses.entries()) {
      await dataSource.query(
        `UPDATE ip_geolocations SET "nextRefreshAt" = now() - make_interval(mins => $2) WHERE ip = $1::inet`,
        [address, 1000 - i],
      );
    }
  };

  beforeAll(async () => {
    dataSource = new DataSource({ ...dataSourceOptions, migrationsRun: false, cache: false, logger: false });
    await dataSource.initialize();
    repo = new TypeOrmIpGeolocationRepository(dataSource);

    await dataSource.query(`DELETE FROM ip_observations`);
    await dataSource.query(`DELETE FROM ip_geolocations`);
    const ws: { id: string }[] = await dataSource.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`e2e-ip-geo-${Date.now()}`],
    );
    workspaceId = ws[0].id;
    const target: { id: string }[] = await dataSource.query(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [`ip-geo-${Date.now()}.example.com`, workspaceId],
    );
    const asset: { id: string }[] = await dataSource.query(
      `INSERT INTO assets (value, "targetId", "isPrimary") VALUES ($1, $2, true) RETURNING id`,
      [`ip-geo-${Date.now()}.example.com`, target[0].id],
    );
    assetId = asset[0].id;
  });

  afterAll(async () => {
    await dataSource.query(`DELETE FROM ip_geolocations WHERE ip <<= inet '198.18.0.0/15'`);
    await dataSource.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.query(`DELETE FROM ip_observations WHERE "workspaceId" = $1`, [workspaceId]);
    await dataSource.query(`DELETE FROM ip_geolocations`);
  });

  describe('insertPending', () => {
    it('creates PENDING rows that are due now', async () => {
      const created = await repo.insertPending([ip(1), ip(2)]);

      expect(created).toBe(2);
      const row = await rowOf(ip(1));
      expect(row).toMatchObject({
        status: 'PENDING',
        countryCode: null,
        geoUpdatedAt: null,
        geoChangedAt: null,
        failureCount: 0,
        lastError: null,
        source: null,
      });
      expect(row!.nextRefreshAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('is idempotent: existing rows are left alone and only new ones are counted', async () => {
      await repo.insertPending([ip(1), ip(2)]);
      await dataSource.query(`UPDATE ip_geolocations SET status = 'RESOLVED', "countryCode" = 'VN' WHERE ip = $1::inet`, [
        ip(1),
      ]);

      const created = await repo.insertPending([ip(2), ip(3), ip(3)]);

      expect(created).toBe(1);
      expect(await count()).toBe(3);
      expect(await rowOf(ip(1))).toMatchObject({ status: 'RESOLVED', countryCode: 'VN' });
    });

    it('does nothing for no addresses', async () => {
      await expect(repo.insertPending([])).resolves.toBe(0);
    });

    it('stores the same row for two spellings of an IPv6 address', async () => {
      await repo.insertPending(['2606:4700::1111', '2606:4700:0:0:0:0:0:1111']);

      expect(await count()).toBe(1);
    });

    it('keeps an IPv4-mapped address IPv6, so an observation of it joins its row', async () => {
      await observe(['::ffff:8.8.8.8']);

      // canonicalIp text of the observed value; Postgres: inet('::ffff:8.8.8.8') <> inet('8.8.8.8')
      await repo.insertPending(['::ffff:808:808']);

      const joined: { ip: string }[] = await dataSource.query(
        `SELECT host(g.ip) AS ip FROM ip_observations io JOIN ip_geolocations g ON g.ip = io.ip`,
      );
      expect(joined).toEqual([{ ip: '::ffff:8.8.8.8' }]);
    });

    it('inserts more rows than one batch holds', async () => {
      const created = await repo.insertPending(ips(0, 12_000));

      expect(created).toBe(12_000);
      expect(await count()).toBe(12_000);
    });
  });

  describe('claimDue', () => {
    it('takes the oldest due rows first, up to the limit, and returns them as states', async () => {
      const all = ips(10, 4);
      await observe(all);
      await repo.insertPending(all);
      await makeDue(all); // all[0] is the oldest

      const claimed = await repo.claimDue(2, LEASE_MS);

      expect(claimed.map((s) => s.ip).sort()).toEqual([all[0], all[1]].sort());
      expect(claimed[0]).toMatchObject({
        status: IpGeolocationStatus.PENDING,
        failureCount: 0,
        lastError: null,
        geoUpdatedAt: null,
      });
      expect(claimed[0].location.countryCode).toBeNull();
      expect(claimed[0].nextRefreshAt).toBeInstanceOf(Date);
      // The lease the row was taken with: saveOutcomes writes only while the row still carries it
      expect(claimed[0].claimedLease).toEqual(claimed[0].nextRefreshAt);
    });

    it('leases the claimed rows so another worker does not take them', async () => {
      const all = ips(20, 3);
      await observe(all);
      await repo.insertPending(all);

      const first = await repo.claimDue(10, LEASE_MS);
      const second = await repo.claimDue(10, LEASE_MS);

      expect(first).toHaveLength(3);
      expect(second).toHaveLength(0);
      const row = await rowOf(all[0]);
      const lease = row!.nextRefreshAt.getTime() - Date.now();
      expect(lease).toBeGreaterThan(LEASE_MS - 30_000);
      expect(lease).toBeLessThanOrEqual(LEASE_MS + 5_000);
    });

    it('takes a row again once its lease has expired', async () => {
      const all = ips(30, 1);
      await observe(all);
      await repo.insertPending(all);
      await repo.claimDue(10, LEASE_MS);

      await makeDue(all);

      expect(await repo.claimDue(10, LEASE_MS)).toHaveLength(1);
    });

    it('does not take rows that are not due yet', async () => {
      const all = ips(40, 2);
      await observe(all);
      await repo.insertPending(all);
      await dataSource.query(`UPDATE ip_geolocations SET "nextRefreshAt" = now() + interval '1 day' WHERE ip = $1::inet`, [
        all[0],
      ]);

      const claimed = await repo.claimDue(10, LEASE_MS);

      expect(claimed.map((s) => s.ip)).toEqual([all[1]]);
    });

    it('does not take an address that no observation points at', async () => {
      await observe([ip(50)]);
      await repo.insertPending([ip(50), ip(51)]);

      const claimed = await repo.claimDue(10, LEASE_MS);

      expect(claimed.map((s) => s.ip)).toEqual([ip(50)]);
    });

    it('never hands the same row to two concurrent claims', async () => {
      const all = ips(60, 10);
      await observe(all);
      await repo.insertPending(all);

      const [a, b] = await Promise.all([repo.claimDue(6, LEASE_MS), repo.claimDue(6, LEASE_MS)]);

      const claimed = [...a, ...b].map((s) => s.ip);
      expect(new Set(claimed).size).toBe(claimed.length);
      // Whatever the concurrent claims skipped is still available
      const rest = (await repo.claimDue(100, LEASE_MS)).map((s) => s.ip);
      expect(new Set([...claimed, ...rest])).toEqual(new Set(all));
    });

    it('returns the stored geo values with the numeric ASN', async () => {
      const all = ips(80, 1);
      await observe(all);
      await repo.insertPending(all);
      const [pending] = await repo.claimDue(1, LEASE_MS);
      const geo = IpGeolocation.rehydrate(pending);
      geo.applyResolved({ ...vn, asn: 4_294_967_295 }, 'dbip-lite', ctx());
      await repo.saveOutcomes([geo.state]);
      await makeDue(all);

      const [claimed] = await repo.claimDue(1, LEASE_MS);

      expect(claimed).toMatchObject({
        ip: all[0],
        status: IpGeolocationStatus.RESOLVED,
        source: 'dbip-lite',
        location: { ...vn, asn: 4_294_967_295 },
      });
    });
  });

  describe('saveOutcomes', () => {
    const claimOne = async (address: string): Promise<IpGeolocation> => {
      await makeDue([address]);
      const [state] = await repo.claimDue(1, LEASE_MS);
      return IpGeolocation.rehydrate(state);
    };

    beforeEach(async () => {
      await observe([ip(100)]);
      await repo.insertPending([ip(100)]);
    });

    it('stores a resolved location and stamps geoChangedAt', async () => {
      const geo = await claimOne(ip(100));
      const now = new Date('2026-06-01T00:00:00.000Z');
      geo.applyResolved(vn, 'dbip-lite', ctx(now));

      await repo.saveOutcomes([geo.state]);

      const row = await rowOf(ip(100));
      expect(row).toMatchObject({
        status: 'RESOLVED',
        countryCode: 'VN',
        city: 'Hanoi',
        asn: '18403',
        source: 'dbip-lite',
        failureCount: 0,
        lastError: null,
      });
      expect(row!.geoUpdatedAt).toEqual(now);
      expect(row!.geoChangedAt).toEqual(now);
      expect(row!.nextRefreshAt).toEqual(geo.state.nextRefreshAt);
    });

    it('moves geoChangedAt only when a geo value differs', async () => {
      const t1 = new Date('2026-06-01T00:00:00.000Z');
      const t2 = new Date('2026-06-16T00:00:00.000Z');
      const t3 = new Date('2026-07-01T00:00:00.000Z');

      let geo = await claimOne(ip(100));
      geo.applyResolved(vn, 'dbip-lite', ctx(t1));
      await repo.saveOutcomes([geo.state]);

      // Same values again
      geo = await claimOne(ip(100));
      geo.applyResolved({ ...vn }, 'dbip-lite', ctx(t2));
      await repo.saveOutcomes([geo.state]);
      let row = await rowOf(ip(100));
      expect(row!.geoUpdatedAt).toEqual(t2);
      expect(row!.geoChangedAt).toEqual(t1);

      // A value changes
      geo = await claimOne(ip(100));
      geo.applyResolved({ ...vn, city: 'Da Nang' }, 'dbip-lite', ctx(t3));
      await repo.saveOutcomes([geo.state]);
      row = await rowOf(ip(100));
      expect(row).toMatchObject({ city: 'Da Nang' });
      expect(row!.geoChangedAt).toEqual(t3);
    });

    it('clears the geo values for NOT_FOUND', async () => {
      let geo = await claimOne(ip(100));
      geo.applyResolved(vn, 'dbip-lite', ctx());
      await repo.saveOutcomes([geo.state]);

      geo = await claimOne(ip(100));
      geo.applyNotFound('dbip-lite', ctx());
      await repo.saveOutcomes([geo.state]);

      expect(await rowOf(ip(100))).toMatchObject({ status: 'NOT_FOUND', countryCode: null, city: null, asn: null });
    });

    it('keeps the stored geo values on a transient failure and records the failure', async () => {
      let geo = await claimOne(ip(100));
      geo.applyResolved(vn, 'dbip-lite', ctx());
      await repo.saveOutcomes([geo.state]);
      const before = await rowOf(ip(100));

      geo = await claimOne(ip(100));
      geo.applyTransientFailure('geo service down', ctx());
      await repo.saveOutcomes([geo.state]);

      const row = await rowOf(ip(100));
      expect(row).toMatchObject({
        status: 'RESOLVED',
        countryCode: 'VN',
        city: 'Hanoi',
        failureCount: 1,
        lastError: 'geo service down',
      });
      expect(row!.geoUpdatedAt).toEqual(before!.geoUpdatedAt);
      expect(row!.geoChangedAt).toEqual(before!.geoChangedAt);
    });

    it('saves a batch of different outcomes in one call and touches no other row', async () => {
      const others = ips(200, 3);
      await observe(others);
      await repo.insertPending(others);
      await makeDue(others);
      const claimed = (await repo.claimDue(3, LEASE_MS)).map((s) => IpGeolocation.rehydrate(s));
      const untouched = await rowOf(ip(100));
      claimed[0].applyResolved(vn, 'dbip-lite', ctx());
      claimed[1].applyNotFound('dbip-lite', ctx());
      claimed[2].applyNonPublic(ctx());

      await repo.saveOutcomes(claimed.map((c) => c.state));

      const statuses = await Promise.all(claimed.map(async (c) => (await rowOf(c.ip))!.status));
      expect(statuses).toEqual(['RESOLVED', 'NOT_FOUND', 'NON_PUBLIC']);
      expect(await rowOf(ip(100))).toEqual(untouched);
    });

    it('accepts an empty list', async () => {
      await expect(repo.saveOutcomes([])).resolves.toBe(0);
    });

    it('answers how many outcomes it wrote', async () => {
      const geo = await claimOne(ip(100));
      geo.applyResolved(vn, 'dbip-lite', ctx());

      await expect(repo.saveOutcomes([geo.state])).resolves.toBe(1);
    });

    it('does not let a worker that lost its lease overwrite a newer outcome', async () => {
      const stale = await claimOne(ip(100)); // worker A takes the row...
      await makeDue([ip(100)]); // ...is too slow: the lease expires...
      const fresh = IpGeolocation.rehydrate((await repo.claimDue(1, LEASE_MS + 60_000))[0]); // ...and B takes it
      fresh.applyResolved(vn, 'dbip-lite', ctx(new Date('2026-06-02T00:00:00.000Z')));
      await expect(repo.saveOutcomes([fresh.state])).resolves.toBe(1);

      stale.applyResolved({ ...vn, city: 'Old answer' }, 'dbip-lite', ctx(new Date('2026-06-01T00:00:00.000Z')));
      await expect(repo.saveOutcomes([stale.state])).resolves.toBe(0);

      expect(await rowOf(ip(100))).toMatchObject({ city: 'Hanoi', countryCode: 'VN' });
    });

    it('does not let a worker overwrite a row that another worker holds the lease of', async () => {
      const stale = await claimOne(ip(100));
      await makeDue([ip(100)]);
      await repo.claimDue(1, LEASE_MS + 60_000); // B holds the row, has not saved yet
      stale.applyResolved(vn, 'dbip-lite', ctx());

      await expect(repo.saveOutcomes([stale.state])).resolves.toBe(0);

      expect(await rowOf(ip(100))).toMatchObject({ status: 'PENDING', countryCode: null });
    });

    it('writes nothing for a state that was never claimed', async () => {
      const geo = IpGeolocation.pending(ip(100), new Date());
      geo.applyResolved(vn, 'dbip-lite', ctx());

      await expect(repo.saveOutcomes([geo.state])).resolves.toBe(0);

      expect(await rowOf(ip(100))).toMatchObject({ status: 'PENDING' });
    });

    it('writes the outcomes that hold their lease and skips only the others of the same call', async () => {
      await observe([ip(101)]);
      await repo.insertPending([ip(101)]);
      const [a, b] = (await repo.claimDue(10, LEASE_MS)).map((s) => IpGeolocation.rehydrate(s));
      await makeDue([ip(101)]);
      const taken = (await repo.claimDue(10, LEASE_MS + 60_000)).map((s) => s.ip);
      expect(taken).toHaveLength(1);
      a.applyResolved(vn, 'dbip-lite', ctx());
      b.applyResolved(vn, 'dbip-lite', ctx());

      await expect(repo.saveOutcomes([a.state, b.state])).resolves.toBe(1);
    });

    it('stores text that tries to break out of the statement as plain data', async () => {
      const geo = await claimOne(ip(100));
      geo.applyResolved({ ...vn, city: "x'); DROP TABLE ip_geolocations; --" }, 'dbip-lite', ctx());

      await repo.saveOutcomes([geo.state]);

      expect(await rowOf(ip(100))).toMatchObject({ city: "x'); DROP TABLE ip_geolocations; --" });
    });
  });

  describe('discoverMissing', () => {
    it('creates PENDING rows for observed addresses that have none', async () => {
      const all = ips(300, 3);
      await observe(all);

      const window = await repo.discoverMissing(null, 100);

      expect(window).toEqual({ created: 3, scanned: 3, cursor: null });
      expect(await rowOf(all[0])).toMatchObject({ status: 'PENDING' });
      expect(await count()).toBe(3);
    });

    it('records an observed IPv4-mapped address exactly as observed, so it joins', async () => {
      await observe(['::ffff:9.9.9.9']);

      await repo.discoverMissing(null, 100);

      const joined: { ip: string }[] = await dataSource.query(
        `SELECT host(g.ip) AS ip FROM ip_observations io JOIN ip_geolocations g ON g.ip = io.ip`,
      );
      expect(joined).toEqual([{ ip: '::ffff:9.9.9.9' }]);
    });

    it('leaves existing rows alone and is idempotent', async () => {
      const all = ips(310, 2);
      await observe(all);
      await repo.insertPending([all[0]]);
      await dataSource.query(`UPDATE ip_geolocations SET status = 'RESOLVED', "countryCode" = 'VN' WHERE ip = $1::inet`, [
        all[0],
      ]);

      expect((await repo.discoverMissing(null, 100)).created).toBe(1);
      expect((await repo.discoverMissing(null, 100)).created).toBe(0);
      expect(await rowOf(all[0])).toMatchObject({ status: 'RESOLVED', countryCode: 'VN' });
    });

    it('creates one row for an address observed many times', async () => {
      await observe([ip(320)]);
      await dataSource.query(
        `INSERT INTO ip_observations ("workspaceId", "assetId", ip, source) VALUES ($1, $2, $3, 'dns_aaaa')`,
        [workspaceId, assetId, ip(320)],
      );

      // Two observation rows are read, one address is created
      expect(await repo.discoverMissing(null, 100)).toEqual({ created: 1, scanned: 2, cursor: null });
    });

    it('reads at most one window of observations per call and reports where it stopped', async () => {
      await observe(ips(330, 25));

      const first = await repo.discoverMissing(null, 10);

      expect(first.scanned).toBe(10);
      expect(first.created).toBe(10);
      expect(first.cursor).toBe(ip(339)); // the highest address read
      expect(await count()).toBe(10);
    });

    it('finds every missing address over several windows, wherever the existing rows are', async () => {
      const all = ips(350, 25);
      await observe(all);
      // Rows exist for every third address: the rest are missing
      const known = all.filter((_, i) => i % 3 === 0);
      await repo.insertPending(known);
      const missing = all.filter((_, i) => i % 3 !== 0);

      let cursor: string | null = null;
      let created = 0;
      let calls = 0;
      do {
        const window: Awaited<ReturnType<typeof repo.discoverMissing>> = await repo.discoverMissing(cursor, 10);
        created += window.created;
        calls++;
        expect(window.scanned).toBeLessThanOrEqual(10);
        cursor = window.cursor;
      } while (cursor !== null && calls < 10);

      expect(cursor).toBeNull(); // the walk reached the end of the observations
      expect(calls).toBe(3); // 25 rows, windows of 10
      expect(created).toBe(missing.length);
      expect(await count()).toBe(all.length);
      for (const address of missing) expect(await rowOf(address)).toMatchObject({ status: 'PENDING' });
    });

    it('counts an address that straddles two windows once and loses none', async () => {
      const [a, b] = ips(380, 2);
      await observe([a, b]);
      // b is observed three more times, from other sources: its rows span the window border
      for (const source of ['dns_aaaa', 'httpx_a', 'resolver']) {
        await dataSource.query(
          `INSERT INTO ip_observations ("workspaceId", "assetId", ip, source) VALUES ($1, $2, $3, $4)`,
          [workspaceId, assetId, b, source],
        );
      }

      let cursor: string | null = null;
      let created = 0;
      let calls = 0;
      do {
        const window: Awaited<ReturnType<typeof repo.discoverMissing>> = await repo.discoverMissing(cursor, 2);
        created += window.created;
        cursor = window.cursor;
        calls++;
      } while (cursor !== null && calls < 10);

      expect(created).toBe(2);
      expect(await count()).toBe(2);
    });

    it('does nothing, and reports the end, when every observed address has a row', async () => {
      await observe([ip(340)]);
      await repo.insertPending([ip(340)]);

      expect(await repo.discoverMissing(null, 100)).toEqual({ created: 0, scanned: 1, cursor: null });
    });

    it('reports an empty window when nothing is observed after the cursor', async () => {
      await observe([ip(341)]);

      expect(await repo.discoverMissing(ip(341), 100)).toEqual({ created: 0, scanned: 0, cursor: null });
    });
  });

  describe('deleteOrphans', () => {
    const age = (address: string, ms: number) =>
      dataSource.query(
        `UPDATE ip_geolocations
            SET "createdAt" = now() - make_interval(secs => $2), "geoUpdatedAt" = NULL
          WHERE ip = $1::inet`,
        [address, ms / 1000],
      );

    it('deletes rows nothing observes once they are older than the one day grace', async () => {
      await repo.insertPending([ip(400), ip(401)]);
      await age(ip(400), 2 * DAY_MS);
      await age(ip(401), DAY_MS / 2);

      const deleted = await repo.deleteOrphans(100);

      expect(deleted).toBe(1);
      expect(await rowOf(ip(400))).toBeUndefined();
      expect(await rowOf(ip(401))).toBeDefined();
    });

    it('measures the grace from the last lookup when there was one', async () => {
      await repo.insertPending([ip(410)]);
      await dataSource.query(
        `UPDATE ip_geolocations
            SET "createdAt" = now() - interval '30 days', "geoUpdatedAt" = now() - interval '1 hour'
          WHERE ip = $1::inet`,
        [ip(410)],
      );

      expect(await repo.deleteOrphans(100)).toBe(0);
    });

    it('keeps rows that an observation still points at', async () => {
      await observe([ip(420)]);
      await repo.insertPending([ip(420)]);
      await age(ip(420), 10 * DAY_MS);

      expect(await repo.deleteOrphans(100)).toBe(0);
      expect(await rowOf(ip(420))).toBeDefined();
    });

    it('deletes in batches: at most the limit per call', async () => {
      const all = ips(430, 5);
      await repo.insertPending(all);
      for (const address of all) await age(address, 3 * DAY_MS);

      expect(await repo.deleteOrphans(2)).toBe(2);
      expect(await count()).toBe(3);
      expect(await repo.deleteOrphans(2)).toBe(2);
      expect(await repo.deleteOrphans(2)).toBe(1);
      expect(await count()).toBe(0);
    });

    it('counts the grace from the last lookup, not from the moment the last observation went away', async () => {
      // Documented semantics (invariant 8 of the module): there is no "orphaned since" column
      await observe([ip(450)]);
      await repo.insertPending([ip(450)]);
      await dataSource.query(
        `UPDATE ip_geolocations SET "geoUpdatedAt" = now() - interval '10 days' WHERE ip = $1::inet`,
        [ip(450)],
      );
      await unobserve([ip(450)]); // orphaned just now

      expect(await repo.deleteOrphans(100)).toBe(1);
    });

    it('gives an address back its row when it is observed again after the prune', async () => {
      await observe([ip(460)]);
      await repo.insertPending([ip(460)]);
      await age(ip(460), 3 * DAY_MS);
      await unobserve([ip(460)]);
      expect(await repo.deleteOrphans(100)).toBe(1);

      // The ingest observes it again; its post-commit request goes through insertPending
      await observe([ip(460)]);
      expect(await repo.insertPending([ip(460)])).toBe(1);

      expect(await rowOf(ip(460))).toMatchObject({ status: 'PENDING' });
    });

    it('lets the backfill recreate a row that a prune deleted just after a new observation arrived', async () => {
      // The prune read "no observation", the ingest committed, the prune deleted:
      // the observation exists and the row does not. The next sweep restores it.
      await observe([ip(470)]);
      await repo.insertPending([ip(470)]);
      await dataSource.query(`DELETE FROM ip_geolocations WHERE ip = $1::inet`, [ip(470)]);

      expect((await repo.discoverMissing(null, 100)).created).toBe(1);
      expect(await rowOf(ip(470))).toMatchObject({ status: 'PENDING' });
    });

    it('deletes a row once its last observation is gone', async () => {
      await observe([ip(440)]);
      await repo.insertPending([ip(440)]);
      await age(ip(440), 3 * DAY_MS);
      expect(await repo.deleteOrphans(100)).toBe(0);

      await unobserve([ip(440)]);

      expect(await repo.deleteOrphans(100)).toBe(1);
    });
  });

  describe('hasDue', () => {
    it('is false for an empty table', async () => {
      await expect(repo.hasDue()).resolves.toBe(false);
    });

    it('is true when an observed row is due', async () => {
      await observe([ip(500)]);
      await repo.insertPending([ip(500)]);

      await expect(repo.hasDue()).resolves.toBe(true);
    });

    it('ignores due rows nothing observes and rows that are not due yet', async () => {
      await repo.insertPending([ip(510)]);
      await observe([ip(511)]);
      await repo.insertPending([ip(511)]);
      await dataSource.query(`UPDATE ip_geolocations SET "nextRefreshAt" = now() + interval '1 day' WHERE ip = $1::inet`, [
        ip(511),
      ]);

      await expect(repo.hasDue()).resolves.toBe(false);
    });
  });
});
