import type { DataSource } from 'typeorm';
import { AssetQueryService } from '../src/modules/assets/asset-query.service';
import { StatisticService } from '../src/modules/statistic/statistic.service';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * The Hosts tab is the inventory the dashboard's host card links to
 * (issue #940), against real Postgres.
 *
 * Proofs:
 *  1. Every discovered host is listed, hosts without services with a count of 0.
 *  2. Its total equals the dashboard count (`StatisticService.getAssetCounts`).
 *  3. GIT_ORG repository assets are never hosts.
 *  4. `hasServices` narrows the list to hosts with or without services.
 *  5. Search finds hosts without services and matches `%` / `_` literally.
 *  6. Service filters and the date range keep working on the host rows.
 */
describe('Host inventory (e2e)', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let dataSource: DataSource;
  let assets: AssetQueryService;
  let statistics: StatisticService;
  let workspaceId: string;
  let userId: string;

  const domain = `e2e-hosts-${Date.now()}.example.com`;
  const web = `web.${domain}`;
  const idleA = `idle-a.${domain}`;
  const idleB = `idle_b.${domain}`;
  const repo = `https://github.com/e2e-hosts-${Date.now()}/repo`;

  const listQuery = (extra: Record<string, unknown> = {}) =>
    ({
      page: 1,
      limit: 50,
      sortBy: 'host',
      sortOrder: 'ASC',
      ...extra,
    }) as never;

  const hostsOf = async (extra: Record<string, unknown> = {}) =>
    (await assets.getHostAssets(listQuery(extra), workspaceId)).data.map(
      (row) => row.host,
    );

  const one = async (sql: string, params: unknown[]): Promise<string> => {
    const rows: { id: string }[] = await dataSource.query(sql, params);
    return rows[0].id;
  };

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;
    assets = app.app.get(AssetQueryService);
    statistics = app.app.get(StatisticService);

    const ctx = await createUserWithWorkspace(app.server, 'hosts');
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;

    const targetId = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domain, workspaceId],
    );
    const orgTargetId = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'GIT_ORG') RETURNING id`,
      [`https://github.com/e2e-hosts-${Date.now()}`, workspaceId],
    );

    const webId = await one(
      `INSERT INTO assets (value, "targetId", "createdAt") VALUES ($1, $2, now()) RETURNING id`,
      [web, targetId],
    );
    await dataSource.query(
      `INSERT INTO assets (value, "targetId", "createdAt")
       VALUES ($1, $3, now()), ($2, $3, now() - interval '30 days')`,
      [idleA, idleB, targetId],
    );
    await dataSource.query(
      `INSERT INTO assets (value, "targetId") VALUES ($1, $2)`,
      [repo, orgTargetId],
    );
    await dataSource.query(
      `INSERT INTO asset_services (value, port, "assetId") VALUES ($1, 80, $3), ($2, 443, $3)`,
      [`${web}:80`, `${web}:443`, webId],
    );
  });

  afterAll(async () => {
    await cleanupE2eData(dataSource, {
      workspaceIds: [workspaceId],
      userIds: [userId],
    });
    await closeTestApp(app.app);
  });

  it('lists every discovered host, hosts without services with a count of 0', async () => {
    const res = await assets.getHostAssets(listQuery(), workspaceId);

    expect(Number(res.total)).toBe(3);
    expect(
      Object.fromEntries(res.data.map((row) => [row.host, row.assetCount])),
    ).toEqual({ [idleA]: 0, [idleB]: 0, [web]: 2 });
  });

  it('never lists GIT_ORG repository assets', async () => {
    expect(await hostsOf()).not.toContain(repo);
  });

  it('totals the same hosts the dashboard counts', async () => {
    const res = await assets.getHostAssets(listQuery(), workspaceId);
    const counts = await statistics.getAssetCounts({
      workspaceIds: [workspaceId],
    });

    expect(counts).toEqual([{ workspaceId, count: '3' }]);
    expect(Number(res.total)).toBe(3);
  });

  it('hasServices narrows the list to hosts with or without services', async () => {
    const filter = (value: string) => ({
      filter: {
        logic: 'and',
        items: [{ field: 'hasServices', op: 'eq', value }],
      },
    });

    expect(await hostsOf(filter('true'))).toEqual([web]);
    expect(await hostsOf(filter('false'))).toEqual([idleA, idleB]);
  });

  it('search finds hosts without services and matches LIKE metacharacters literally', async () => {
    expect(await hostsOf({ value: 'idle-a' })).toEqual([idleA]);
    expect(await hostsOf({ value: 'idle_' })).toEqual([idleB]);
    expect(await hostsOf({ value: '%' })).toEqual([]);
  });

  it('service filters only match hosts that have a matching service', async () => {
    expect(await hostsOf({ ports: ['80'] })).toEqual([web]);
  });

  it('the date range filters on when the host was discovered', async () => {
    const lastWeek = new Date(Date.now() - 7 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10);

    expect(await hostsOf({ startDate: lastWeek })).toEqual([idleA, web]);
  });
});