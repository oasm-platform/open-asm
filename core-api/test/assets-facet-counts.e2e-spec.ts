import type { DataSource } from 'typeorm';
import { AssetQueryService } from '../src/modules/assets/asset-query.service';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * Every facet tab returns `assetCount` as a number, as its DTO declares,
 * against real Postgres. `COUNT(...)` is a bigint that the pg driver hands
 * back as a string; the console only picks a plural form ("1 service") for a
 * numeric count and otherwise renders the raw i18n key.
 */
describe('Asset facet counts (e2e)', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let dataSource: DataSource;
  let assets: AssetQueryService;
  let workspaceId: string;
  let userId: string;

  const domain = `e2e-counts-${Date.now()}.example.com`;

  const listQuery = (sortBy: string) =>
    ({ page: 1, limit: 50, sortBy, sortOrder: 'ASC' }) as never;

  const one = async (sql: string, params: unknown[]): Promise<string> => {
    const rows: { id: string }[] = await dataSource.query(sql, params);
    return rows[0].id;
  };

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;
    assets = app.app.get(AssetQueryService);

    const ctx = await createUserWithWorkspace(app.server, 'counts');
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;

    const targetId = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domain, workspaceId],
    );
    const assetId = await one(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2) RETURNING id`,
      [domain, targetId],
    );
    const serviceId = await one(
      `INSERT INTO asset_services (value, port, "assetId") VALUES ($1, 443, $2) RETURNING id`,
      [`${domain}:443`, assetId],
    );
    const responseId = await one(
      `INSERT INTO http_responses ("assetServiceId", failed, status_code) VALUES ($1, false, 200) RETURNING id`,
      [serviceId],
    );
    await dataSource.query(
      `INSERT INTO http_status_codes ("httpResponseId", "assetServiceId", "statusCode", "isPrimary") VALUES ($1, $2, 200, true)`,
      [responseId, serviceId],
    );
    await dataSource.query(
      `INSERT INTO http_response_technologies ("httpResponseId", "assetServiceId", name, version) VALUES ($1, $2, 'Nginx', '1.25')`,
      [responseId, serviceId],
    );
    await dataSource.query(
      `INSERT INTO ip_observations ("assetId", ip, source) VALUES ($1, '192.0.2.44', 'dns_a')`,
      [assetId],
    );
    await dataSource.query(
      `INSERT INTO discovered_urls (url, "assetServiceId") VALUES ($1, $2)`,
      [`https://${domain}/login`, serviceId],
    );
  });

  afterAll(async () => {
    await cleanupE2eData(dataSource, {
      workspaceIds: [workspaceId],
      userIds: [userId],
    });
    await closeTestApp(app.app);
  });

  it.each([
    ['IP', () => assets.getIpAssets(listQuery('ip'), workspaceId)],
    ['port', () => assets.getPortAssets(listQuery('port'), workspaceId)],
    ['URL', () => assets.getUrlAssets(listQuery('url'), workspaceId)],
    [
      'technology',
      () => assets.getTechnologyAssets(listQuery('technology'), workspaceId),
    ],
    [
      'status code',
      () => assets.getStatusCodeAssets(listQuery('statusCode'), workspaceId),
    ],
    ['host', () => assets.getHostAssets(listQuery('host'), workspaceId)],
    ['tag', () => assets.getTagAssets(listQuery('tag'), workspaceId)],
  ])('the %s tab counts services as numbers', async (_, list) => {
    const { data } = await list();

    for (const row of data) {
      expect(typeof row.assetCount).toBe('number');
    }
    expect(data.map((row) => row.assetCount)).not.toContain(Number.NaN);
  });

  it('lists the seeded rows, so the type checks above are not vacuous', async () => {
    const counts = await Promise.all([
      assets.getIpAssets(listQuery('ip'), workspaceId),
      assets.getPortAssets(listQuery('port'), workspaceId),
      assets.getUrlAssets(listQuery('url'), workspaceId),
      assets.getTechnologyAssets(listQuery('technology'), workspaceId),
      assets.getStatusCodeAssets(listQuery('statusCode'), workspaceId),
    ]);

    expect(counts.map((res) => res.data.map((row) => row.assetCount))).toEqual(
      [[1], [1], [1], [1], [1]],
    );
  });
});