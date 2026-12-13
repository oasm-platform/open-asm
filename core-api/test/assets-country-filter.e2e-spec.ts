import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { AssetQueryService } from '../src/modules/assets/asset-query.service';
import { StatisticService } from '../src/modules/statistic/statistic.service';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * The `country` filter and the dashboard's IP locations against real
 * Postgres, over geolocations seeded straight into `ip_geolocations`.
 *
 * Proofs:
 *  1. `getAssetLocations` of a workspace never counts an IP observed only in
 *     another workspace (`ip_geolocations` is global, the count is not).
 *  2. For every country, the IP tab filtered `country eq X` totals exactly
 *     the dashboard's count for X.
 *  3. On the IP tab the country condition also restricts the IP rows: an
 *     asset with IPs in US and DE lists only its US IP under `country eq US`.
 *  4. The Services and Hosts tabs keep the assets with at least one DNS IP in
 *     the country (`neq` / `in` included); NON_PUBLIC and unresolved IPs never
 *     match a country.
 *  5. A malformed country code is rejected with 400.
 *  6. Only a RESOLVED location counts, in the IP tab, the filter and the
 *     dashboard alike: a row that is not resolved but still carries a country
 *     code never matches.
 *
 * The seeded addresses are fixed (the table is global, keyed by IP), so they
 * are removed before and after the suite; their rows are not due for refresh,
 * so the enrichment cron of the booted app leaves them alone.
 */
describe('Asset country filter (e2e)', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let assets: AssetQueryService;
  let statistics: StatisticService;
  let headersA: Record<string, string>;
  let workspaceA: string;
  let workspaceB: string;
  let workspaceC: string;
  let svcStale: string;
  let userIds: string[] = [];

  const stamp = Date.now();
  const domainA = `e2e-country-a-${stamp}.example.com`;
  const domainB = `e2e-country-b-${stamp}.example.com`;
  const usDeHost = `us-de.${domainA}`;
  const vnHost = `vn.${domainA}`;
  const idleDeHost = `idle-de.${domainA}`;
  const pendingHost = `pending.${domainA}`;
  const otherHost = `other.${domainB}`;

  // Workspace A
  const US_1 = '203.0.113.201'; // on usDeHost and vnHost: one IP, counted once
  const US_2 = '203.0.113.202';
  const DE_1 = '2001:db8:de::1'; // dns_aaaa
  const DE_IDLE = '203.0.113.203'; // only on a host without services
  const VN_1 = '203.0.113.204'; // also observed in workspace B
  const PRIVATE = '10.123.45.67'; // NON_PUBLIC
  const NO_GEO = '203.0.113.205'; // no geolocation row yet
  const JP_HTTPX = '203.0.113.206'; // httpx answer, not a DNS IP
  // Workspace B only
  const US_B = '203.0.113.207';
  const JP_B = '203.0.113.208';

  // Workspace C only: a row that is not RESOLVED but still carries a country code
  const STALE_US = '203.0.113.209';

  const SEEDED = [US_1, US_2, DE_1, DE_IDLE, VN_1, PRIVATE, NO_GEO, JP_HTTPX, US_B, JP_B, STALE_US];

  const COUNTRY_NAMES: Record<string, string> = {
    US: 'United States',
    DE: 'Germany',
    VN: 'Vietnam',
    JP: 'Japan',
  };

  let svcUsDe: string;
  let svcVn: string;
  let svcPending: string;
  let svcOther: string;

  const listQuery = (extra: Record<string, unknown> = {}) =>
    ({
      page: 1,
      limit: 50,
      sortBy: 'ip',
      sortOrder: 'ASC',
      ...extra,
    }) as never;

  const country = (op: string, value: string | string[]) => ({
    logic: 'and',
    items: [{ field: 'country', op, value }],
  });

  const one = async (sql: string, params: unknown[]): Promise<string> => {
    const rows: { id: string }[] = await dataSource.query(sql, params);
    return rows[0].id;
  };

  const seedAsset = async (targetId: string, host: string, withService: boolean) => {
    const assetId = await one(
      `INSERT INTO assets (value, "targetId", "isPrimary") VALUES ($1, $2, false) RETURNING id`,
      [host, targetId],
    );
    const serviceId = withService
      ? await one(
          `INSERT INTO asset_services (value, port, "assetId") VALUES ($1, 443, $2) RETURNING id`,
          [host, assetId],
        )
      : '';
    return { assetId, serviceId };
  };

  const observe = (assetId: string, ip: string, source = ip.includes(':') ? 'dns_aaaa' : 'dns_a') =>
    dataSource.query(
      `INSERT INTO ip_observations ("assetId", ip, source) VALUES ($1, $2, $3)`,
      [assetId, ip, source],
    );

  const resolved = (ip: string, code: string) =>
    dataSource.query(
      `INSERT INTO ip_geolocations (ip, status, "countryCode", "countryName", source, "geoUpdatedAt", "nextRefreshAt")
       VALUES ($1, 'RESOLVED', $2, $3, 'e2e', now(), now() + interval '30 days')`,
      [ip, code, COUNTRY_NAMES[code]],
    );

  const removeSeededGeo = () =>
    dataSource.query(`DELETE FROM ip_geolocations WHERE ip = ANY($1::inet[])`, [SEEDED]);

  const ipTab = async (workspaceId: string, filter?: unknown) => {
    const res = await assets.getIpAssets(listQuery(filter ? { filter } : {}), workspaceId);
    return { total: Number(res.total), ips: res.data.map((row) => row.ip), data: res.data };
  };

  const serviceIds = async (workspaceId: string, filter: unknown) =>
    (
      await assets.getManyAsssetServices(
        listQuery({ sortBy: 'createdAt', filter }),
        workspaceId,
      )
    ).data
      .map((row) => row.id)
      .sort();

  const hosts = async (workspaceId: string, filter: unknown) =>
    (await assets.getHostAssets(listQuery({ sortBy: 'host', filter }), workspaceId)).data
      .map((row) => row.host)
      .sort();

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;
    assets = app.app.get(AssetQueryService);
    statistics = app.app.get(StatisticService);

    const ctxA = await createUserWithWorkspace(app.server, 'country-a');
    const ctxB = await createUserWithWorkspace(app.server, 'country-b');
    headersA = ctxA.headers;
    workspaceA = ctxA.workspace.id;
    workspaceB = ctxB.workspace.id;
    const ctxC = await createUserWithWorkspace(app.server, 'country-c');
    workspaceC = ctxC.workspace.id;
    userIds = [ctxA.user.userId, ctxB.user.userId, ctxC.user.userId];

    await removeSeededGeo();

    const targetA = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domainA, workspaceA],
    );
    const targetB = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domainB, workspaceB],
    );

    const usDe = await seedAsset(targetA, usDeHost, true);
    const vn = await seedAsset(targetA, vnHost, true);
    const idleDe = await seedAsset(targetA, idleDeHost, false);
    const pending = await seedAsset(targetA, pendingHost, true);
    const other = await seedAsset(targetB, otherHost, true);
    svcUsDe = usDe.serviceId;
    svcVn = vn.serviceId;
    svcPending = pending.serviceId;
    svcOther = other.serviceId;

    await observe(usDe.assetId, US_1);
    await observe(usDe.assetId, US_2);
    await observe(usDe.assetId, DE_1);
    await observe(vn.assetId, VN_1);
    await observe(vn.assetId, US_1);
    await observe(vn.assetId, PRIVATE);
    await observe(vn.assetId, JP_HTTPX, 'httpx_a');
    await observe(idleDe.assetId, DE_IDLE);
    await observe(pending.assetId, NO_GEO);
    await observe(other.assetId, US_B);
    await observe(other.assetId, JP_B);
    await observe(other.assetId, VN_1);

    await resolved(US_1, 'US');
    await resolved(US_2, 'US');
    await resolved(DE_1, 'DE');
    await resolved(DE_IDLE, 'DE');
    await resolved(VN_1, 'VN');
    await resolved(JP_HTTPX, 'JP');
    await resolved(US_B, 'US');
    await resolved(JP_B, 'JP');
    await dataSource.query(
      `INSERT INTO ip_geolocations (ip, status, "nextRefreshAt")
       VALUES ($1, 'NON_PUBLIC', now() + interval '30 days')`,
      [PRIVATE],
    );

    const targetC = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [`e2e-country-c-${stamp}.example.com`, workspaceC],
    );
    const stale = await seedAsset(targetC, `stale.e2e-country-c-${stamp}.example.com`, true);
    svcStale = stale.serviceId;
    await observe(stale.assetId, STALE_US);
    await dataSource.query(
      `INSERT INTO ip_geolocations (ip, status, "countryCode", "countryName", source, "geoUpdatedAt", "nextRefreshAt")
       VALUES ($1, 'NOT_FOUND', 'US', 'United States', 'e2e', now(), now() + interval '30 days')`,
      [STALE_US],
    );
  });

  afterAll(async () => {
    await removeSeededGeo();
    await cleanupE2eData(dataSource, { workspaceIds: [workspaceA, workspaceB, workspaceC], userIds });
    await closeTestApp(app.app);
  });

  describe('dashboard IP locations', () => {
    it('counts only the DNS IPs of the workspace, each once', async () => {
      const locations = await statistics.getAssetLocations(workspaceA);

      // US_B / JP_B are only in B, JP_HTTPX is not a DNS IP, DE_IDLE's host
      // has no service, PRIVATE is NON_PUBLIC, NO_GEO is not resolved.
      expect(locations).toEqual([
        { countryCode: 'US', country: 'United States', count: 2 },
        { countryCode: 'DE', country: 'Germany', count: 1 },
        { countryCode: 'VN', country: 'Vietnam', count: 1 },
      ]);
    });

    it('counts an IP observed in both workspaces in each of them', async () => {
      const locations = await statistics.getAssetLocations(workspaceB);

      expect(locations).toEqual([
        { countryCode: 'JP', country: 'Japan', count: 1 },
        { countryCode: 'US', country: 'United States', count: 1 },
        { countryCode: 'VN', country: 'Vietnam', count: 1 },
      ]);
    });
  });

  describe('IP tab', () => {
    it.each([
      ['A', () => workspaceA],
      ['B', () => workspaceB],
    ])(
      'totals the dashboard count of every country (workspace %s)',
      async (_label, workspaceOf) => {
        const workspaceId = workspaceOf();
        const locations = await statistics.getAssetLocations(workspaceId);
        expect(locations.length).toBeGreaterThan(0);

        for (const location of locations) {
          const { total, ips } = await ipTab(workspaceId, country('eq', location.countryCode));
          expect({ country: location.countryCode, total }).toEqual({
            country: location.countryCode,
            total: location.count,
          });
          expect(ips).toHaveLength(location.count);
        }
      },
    );

    it('totals 0 for a country the dashboard does not list', async () => {
      // JP_HTTPX is a JP IP in workspace A, but not a DNS IP.
      expect((await ipTab(workspaceA, country('eq', 'JP'))).total).toBe(0);
    });

    it('lists only the US IPs of an asset with IPs in US and DE under country eq US', async () => {
      const { total, ips, data } = await ipTab(workspaceA, country('eq', 'US'));

      expect(total).toBe(2);
      expect(ips).toEqual([US_1, US_2]);
      expect(data.map((row) => row.geoIp?.countryCode)).toEqual(['US', 'US']);
      // US_1 sits on two assets with one service each
      expect(data.find((row) => row.ip === US_1)?.assetCount).toBe(2);
    });

    it('lists only the DE IP of that asset under country eq DE', async () => {
      const { ips } = await ipTab(workspaceA, country('eq', 'DE'));

      expect(ips).toEqual([DE_1]);
    });

    it('restricts the IP rows to the listed countries under country in', async () => {
      const { ips } = await ipTab(workspaceA, country('in', ['VN', 'DE']));

      expect(ips).toEqual([VN_1, DE_1]);
    });

    it('lists every DNS IP of the workspace without a country filter, unresolved ones with geoIp null', async () => {
      const { ips, data } = await ipTab(workspaceA);

      expect(ips).toEqual([PRIVATE, US_1, US_2, VN_1, NO_GEO, DE_1]);
      expect(data.find((row) => row.ip === NO_GEO)?.geoIp).toBeNull();
    });
  });

  describe('only a resolved location counts', () => {
    it('keeps a NOT_FOUND row that still carries a country code out of the IP tab, the filter and the dashboard', async () => {
      const tab = await assets.getIpAssets(listQuery({ filter: country('eq', 'US') }), workspaceC);

      expect(typeof tab.total).toBe('number');
      expect(tab.total).toBe(0);
      expect(tab.data).toEqual([]);
      expect(await serviceIds(workspaceC, country('eq', 'US'))).toEqual([]);
      expect(await hosts(workspaceC, country('eq', 'US'))).toEqual([]);
      expect(await statistics.getAssetLocations(workspaceC)).toEqual([]);
      // Without a filter the IP is listed, its geoIp carries the stored (stale) row as is
      const unfiltered = await ipTab(workspaceC);
      expect(unfiltered.ips).toEqual([STALE_US]);
      expect(svcStale).toBeDefined();
    });

    it('returns the total of the IP tab as a number, not the pg COUNT string', async () => {
      const res = await assets.getIpAssets(listQuery(), workspaceA);

      expect(typeof res.total).toBe('number');
      expect(res.total).toBe(6);
    });
  });

  describe('Services tab', () => {
    it('keeps the services of assets with a DNS IP in the country', async () => {
      expect(await serviceIds(workspaceA, country('eq', 'DE'))).toEqual([svcUsDe]);
      expect(await serviceIds(workspaceA, country('eq', 'VN'))).toEqual([svcVn]);
      expect(await serviceIds(workspaceA, country('eq', 'US'))).toEqual([svcUsDe, svcVn].sort());
      expect(await serviceIds(workspaceA, country('in', ['VN', 'JP']))).toEqual([svcVn]);
    });

    it('keeps assets without any IP in the country under neq / notIn', async () => {
      expect(await serviceIds(workspaceA, country('neq', 'US'))).toEqual([svcPending]);
      expect(await serviceIds(workspaceA, country('notIn', ['DE', 'VN']))).toEqual([svcPending]);
    });

    it('never matches an httpx-only IP or another workspace', async () => {
      expect(await serviceIds(workspaceA, country('eq', 'JP'))).toEqual([]);
      expect(await serviceIds(workspaceB, country('eq', 'VN'))).toEqual([svcOther]);
      expect(await serviceIds(workspaceB, country('eq', 'DE'))).toEqual([]);
    });
  });

  describe('Hosts tab', () => {
    it('keeps the hosts with a DNS IP in the country, hosts without services included', async () => {
      expect(await hosts(workspaceA, country('eq', 'DE'))).toEqual([idleDeHost, usDeHost].sort());
      expect(await hosts(workspaceA, country('in', ['VN', 'JP']))).toEqual([vnHost]);
      expect(await hosts(workspaceB, country('eq', 'VN'))).toEqual([otherHost]);
    });

    it('keeps the hosts without an IP in the country under neq', async () => {
      expect(await hosts(workspaceA, country('neq', 'US'))).toEqual(
        [idleDeHost, pendingHost].sort(),
      );
    });
  });

  it('rejects a malformed country code with 400', async () => {
    for (const value of ['vn', 'VNM', '']) {
      await request(server)
        .get('/api/assets/ip')
        .query({ filter: JSON.stringify(country('eq', value)) })
        .set(headersA)
        .expect(400);
    }
  });
});