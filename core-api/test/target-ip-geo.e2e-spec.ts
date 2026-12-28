import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { AssetQueryService } from '../src/modules/assets/asset-query.service';
import { StatisticService } from '../src/modules/statistic/statistic.service';
import { TargetsService } from '../src/modules/targets/targets.service';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * IP/CIDR targets get real `target_ip` observations (and therefore geo
 * facets), and the boot backfill restores them for an asset that lacks one.
 */
describe('IP and CIDR target geo facets (e2e)', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let assets: AssetQueryService;
  let statistics: StatisticService;
  let targetsService: TargetsService;
  let cookie: string;
  let workspaceId: string;
  let userId: string;

  const IP_TARGET = '8.8.4.4';
  const CIDR_TARGET = '9.9.9.0/30';
  const CIDR_IPS = ['9.9.9.0', '9.9.9.1', '9.9.9.2', '9.9.9.3'];
  const SEEDED = [IP_TARGET, ...CIDR_IPS];

  const listQuery = (extra: Record<string, unknown> = {}) =>
    ({
      page: 1,
      limit: 50,
      sortBy: 'ip',
      sortOrder: 'ASC',
      ...extra,
    }) as never;

  const country = (code: string) => ({
    logic: 'and',
    items: [{ field: 'country', op: 'eq', value: code }],
  });

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;
    assets = app.app.get(AssetQueryService);
    statistics = app.app.get(StatisticService);
    targetsService = app.app.get(TargetsService);

    const ctx = await createUserWithWorkspace(server, 'target-ip-geo');
    cookie = ctx.user.cookie;
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;

    // Seed before creating the targets: requestLookup() inserts PENDING rows
    // with ON CONFLICT DO NOTHING and must not overwrite these RESOLVED rows.
    await dataSource.query(
      'DELETE FROM ip_geolocations WHERE ip = ANY($1::inet[])',
      [SEEDED],
    );
    await dataSource.query(
      `INSERT INTO ip_geolocations (ip, status, "countryCode", "countryName", source, "geoUpdatedAt", "nextRefreshAt")
       VALUES ($1::inet, 'RESOLVED', 'US', 'United States', 'e2e', now(), now() + interval '30 days'),
              ($2::inet, 'RESOLVED', 'DE', 'Germany', 'e2e', now(), now() + interval '30 days')`,
      [IP_TARGET, '9.9.9.1'],
    );

    const res = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({
        targets: [
          { value: IP_TARGET, type: 'IP' },
          { value: CIDR_TARGET, type: 'CIDR' },
        ],
      })
      .expect(201);
    expect(res.body.totalCreated).toBe(2);

    // A service lets the IP tab and the dashboard count these addresses.
    for (const ip of [IP_TARGET, '9.9.9.1']) {
      await dataSource.query(
        `INSERT INTO asset_services (value, port, "assetId")
         SELECT $1::varchar, 443, id FROM assets WHERE value = $1::varchar AND "targetId" IN (
           SELECT id FROM targets WHERE "workspaceId" = $2::uuid
         )`,
        [ip, workspaceId],
      );
    }
  });

  afterAll(async () => {
    await dataSource.query(
      'DELETE FROM ip_geolocations WHERE ip = ANY($1::inet[])',
      [SEEDED],
    );
    await cleanupE2eData(dataSource, {
      workspaceIds: [workspaceId],
      userIds: [userId],
    });
    await closeTestApp(app.app);
  });

  it('creates one target_ip observation per IP and per CIDR address', async () => {
    const rows: Array<{ value: string; ip: string; source: string }> =
      await dataSource.query(
        `SELECT a.value, host(io.ip) AS ip, io.source
           FROM ip_observations io
           JOIN assets a ON a.id = io."assetId"
           JOIN targets t ON t.id = a."targetId"
          WHERE t."workspaceId" = $1
            AND t.type IN ('IP', 'CIDR')
          ORDER BY a.value`,
        [workspaceId],
      );

    expect(rows).toHaveLength(1 + CIDR_IPS.length);
    expect(rows.every((row) => row.source === 'target_ip')).toBe(true);
    expect(rows.map((row) => row.ip)).toEqual(
      [...CIDR_IPS, IP_TARGET].sort(),
    );
  });

  it('exposes the target IPs through the IP tab, country filter and statistics', async () => {
    const us = await assets.getIpAssets(
      listQuery({ filter: country('US') }),
      workspaceId,
    );
    expect(Number(us.total)).toBe(1);
    expect(us.data.map((row) => row.ip)).toEqual([IP_TARGET]);
    expect(us.data[0].geoIp?.countryCode).toBe('US');

    const de = await assets.getIpAssets(
      listQuery({ filter: country('DE') }),
      workspaceId,
    );
    expect(Number(de.total)).toBe(1);
    expect(de.data.map((row) => row.ip)).toEqual(['9.9.9.1']);
    expect(de.data[0].geoIp?.countryCode).toBe('DE');

    const hosts = await assets.getHostAssets(
      listQuery({ sortBy: 'host', filter: country('DE') }),
      workspaceId,
    );
    expect(hosts.data.map((row) => row.host)).toContain('9.9.9.1');

    const locations = await statistics.getAssetLocations(workspaceId);
    expect(locations).toEqual(
      expect.arrayContaining([
        { countryCode: 'DE', country: 'Germany', count: 1 },
        { countryCode: 'US', country: 'United States', count: 1 },
      ]),
    );
  });

  it('backfills a missing target_ip observation and keeps its geo facets', async () => {
    const [assetRow]: Array<{ id: string }> = await dataSource.query(
      `SELECT a.id FROM assets a JOIN targets t ON t.id = a."targetId"
        WHERE t."workspaceId" = $1 AND a.value = $2`,
      [workspaceId, IP_TARGET],
    );
    await dataSource.query(
      `DELETE FROM ip_observations WHERE "assetId" = $1 AND source = 'target_ip'`,
      [assetRow.id],
    );

    await (
      targetsService as unknown as {
        backfillTargetIpObservations: () => Promise<void>;
      }
    ).backfillTargetIpObservations();

    const restored: Array<{ ip: string; source: string }> =
      await dataSource.query(
        `SELECT host(ip) AS ip, source FROM ip_observations
          WHERE "assetId" = $1 AND source = 'target_ip'`,
        [assetRow.id],
      );
    expect(restored).toEqual([{ ip: IP_TARGET, source: 'target_ip' }]);

    const us = await assets.getIpAssets(
      listQuery({ filter: country('US') }),
      workspaceId,
    );
    expect(us.data.map((row) => row.ip)).toContain(IP_TARGET);
    expect(us.data.find((row) => row.ip === IP_TARGET)?.geoIp?.countryCode).toBe(
      'US',
    );
  });
});
