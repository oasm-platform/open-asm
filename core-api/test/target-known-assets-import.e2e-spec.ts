import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AssetQueryService } from '../src/modules/assets/asset-query.service';
import { DataAdapterService } from '../src/modules/data-adapter/data-adapter.service';
import { KNOWN_ASSETS_IMPORT_EVENT } from '../src/modules/targets/known-assets';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * Known hostnames are imported into an existing DOMAIN target (never a new
 * target), outside/covered/rejected rows are explained per row, known IPs are
 * kept as observations, and the import starts a resolve-only dnsx run.
 */
describe('Known hostname import (e2e)', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let assets: AssetQueryService;
  let dataAdapter: DataAdapterService;
  let cookie: string;
  let workspaceId: string;
  let userId: string;
  let root: string;
  let rootTargetId: string;
  let appTargetId: string;

  const KNOWN_IP = '8.8.4.4';
  const RACE_IP = '198.51.100.20';

  const listQuery = (extra: Record<string, unknown> = {}) =>
    ({
      page: 1,
      limit: 50,
      sortBy: 'ip',
      sortOrder: 'ASC',
      ...extra,
    }) as never;

  const waitForResolutionRun = async (): Promise<
    Array<{
      id: string;
      steps: Record<string, unknown>;
      scope: { targetIds?: string[]; assetIds?: string[] };
    }>
  > => {
    for (let i = 0; i < 50; i++) {
      const rows: Array<{
        id: string;
        steps: Record<string, unknown>;
        scope: { targetIds?: string[]; assetIds?: string[] };
      }> = await dataSource.query(
        `SELECT jh.id, jh.steps, jh.scope
           FROM job_histories jh
           JOIN workflows w ON w.id = jh."workflowId"
          WHERE w."filePath" = 'known_host_resolution.yaml'
            AND w."workspaceId" = $1
            AND jh.scope -> 'targetIds' ? $2
          ORDER BY jh."createdAt" DESC
          LIMIT 1`,
        [workspaceId, rootTargetId],
      );
      if (rows.length > 0 && Object.keys(rows[0].steps ?? {}).length > 0) {
        return rows;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return [];
  };

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;
    assets = app.app.get(AssetQueryService);
    dataAdapter = app.app.get(DataAdapterService);

    const ctx = await createUserWithWorkspace(server, 'known-import');
    cookie = ctx.user.cookie;
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;
    const stamp = Date.now();
    root = `known-import-${stamp}.example.com`;

    await dataSource.query(
      'DELETE FROM ip_geolocations WHERE ip = $1::inet',
      [KNOWN_IP],
    );
    await dataSource.query(
      'DELETE FROM ip_geolocations WHERE ip = $1::inet',
      [RACE_IP],
    );
    await dataSource.query(
      `INSERT INTO ip_geolocations (ip, status, "countryCode", "countryName", source, "geoUpdatedAt", "nextRefreshAt")
       VALUES ($1::inet, 'RESOLVED', 'US', 'United States', 'e2e', now(), now() + interval '30 days')`,
      [KNOWN_IP],
    );

    const created = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({
        targets: [
          { value: root, type: 'DOMAIN' },
          { value: `app.${root}`, type: 'DOMAIN' },
        ],
      })
      .expect(201);
    rootTargetId = created.body.created.find(
      (target: { value: string }) => target.value === root,
    ).id;
    appTargetId = created.body.created.find(
      (target: { value: string }) => target.value === `app.${root}`,
    ).id;

    // Simulate a target that was already discovered under the root before it
    // became its own target; the import must still report covered_by_target.
    await dataSource.query(
      `INSERT INTO assets (id, value, "targetId", "isPrimary", "isEnabled", "workspaceId")
       VALUES ($1, $2, $3, false, true, $4)`,
      [randomUUID(), `app.${root}`, rootTargetId, workspaceId],
    );
  });

  afterAll(async () => {
    await dataSource.query(
      'DELETE FROM ip_geolocations WHERE ip = $1::inet',
      [KNOWN_IP],
    );
    await cleanupE2eData(dataSource, {
      workspaceIds: [workspaceId],
      userIds: [userId],
    });
    await closeTestApp(app.app);
  });

  it('imports into the existing DOMAIN target and reports per-row outcomes', async () => {
    const api = `api.${root}`;
    const web = `web.${root}`;
    const known = `known.${root}`;
    const res = await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({
        items: [
          { host: api },
          { host: `https://${web}/login` },
          { host: known, ip: KNOWN_IP },
          { host: `app.${root}`, ip: KNOWN_IP },
          { host: `evil-${root}` },
          { host: '203.0.113.7' },
          { host: `*.${root}` },
          { host: `bad.${root}`, ip: 'not-an-ip' },
          { host: api },
        ],
      })
      .expect(201);

    const results = res.body.results as Array<{
      index: number;
      status: string;
      host?: string;
      assetId?: string;
      target?: { id: string; value: string };
      reason?: string;
    }>;
    expect(results.map((row) => row.status)).toEqual([
      'created',
      'created',
      'created',
      'covered_by_target',
      'rejected',
      'rejected',
      'rejected',
      'rejected',
      'existing',
    ]);
    expect(results[3].target).toEqual({ id: appTargetId, value: `app.${root}` });
    expect(results[3].assetId).toBeUndefined();
    expect(results[4].reason).toBe('outside_target_domain');
    expect(results[5].reason).toBe('ip_not_allowed');
    expect(results[6].reason).toBe('wildcard_not_allowed');
    expect(results[7].reason).toBe('invalid_ip');
    expect(res.body.summary).toEqual({
      created: 3,
      existing: 1,
      coveredByTarget: 1,
      rejected: 4,
    });

    // No target was created by the import.
    const targetRows: Array<{ id: string; value: string }> =
      await dataSource.query(
        `SELECT id, value FROM targets WHERE "workspaceId" = $1 AND type = 'DOMAIN' ORDER BY value`,
        [workspaceId],
      );
    expect(targetRows.map((row) => row.value).sort()).toEqual(
      [root, `app.${root}`].sort(),
    );

    const assetRows: Array<{
      value: string;
      isPrimary: boolean;
      isEnabled: boolean;
      metadata: Record<string, unknown> | null;
    }> = await dataSource.query(
      `SELECT value, "isPrimary", "isEnabled", metadata
         FROM assets WHERE "targetId" = $1 AND value = ANY($2::text[])
        ORDER BY value`,
      [rootTargetId, [api, web, known]],
    );
    expect(assetRows).toHaveLength(3);
    for (const row of assetRows) {
      expect(row.isPrimary).toBe(false);
      expect(row.isEnabled).toBe(true);
      expect((row.metadata as { knownImport?: unknown })?.knownImport).toBeTruthy();
    }

    // The existing root asset was covered by the separate target: no
    // observation (or resolution) may be attached to it.
    const seeded: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM assets WHERE "targetId" = $1 AND value = $2`,
      [rootTargetId, `app.${root}`],
    );
    expect(seeded).toHaveLength(1);
    const seededObservations: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM ip_observations WHERE "assetId" = $1`,
      [seeded[0].id],
    );
    expect(seededObservations).toEqual([]);

    const knownAsset = results[2].assetId as string;
    const observations: Array<{ ip: string; source: string }> =
      await dataSource.query(
        `SELECT host(ip) AS ip, source FROM ip_observations
          WHERE "assetId" = $1 AND source = 'known_ip'`,
        [knownAsset],
      );
    expect(observations).toEqual([{ ip: KNOWN_IP, source: 'known_ip' }]);

    // A later discovery fills the DNS of an imported asset whose first resolve
    // failed (its dnsRecords were null); it must not stay empty forever.
    // A Vercel-style all-empty answer must not mark the row filled...
    const emptyDns = { A: [], AAAA: [], CNAME: [], MX: [], NS: [], SOA: [], TXT: [] };
    await dataAdapter.upsertAssetsByTargetId(rootTargetId, [
      { value: api, dnsRecords: emptyDns },
    ]);
    const afterEmpty: Array<{ dnsRecords: Record<string, string[]> | null }> =
      await dataSource.query(
        `SELECT "dnsRecords" FROM assets WHERE "targetId" = $1 AND value = $2`,
        [rootTargetId, api],
      );
    expect(afterEmpty[0].dnsRecords).toBeNull();
    const facetsAfterEmpty: Array<{ n: string }> = await dataSource.query(
      `SELECT count(*)::text AS n FROM dns_records dr
        JOIN assets a ON a.id = dr."assetId"
       WHERE a."targetId" = $1 AND a.value = $2`,
      [rootTargetId, api],
    );
    expect(facetsAfterEmpty[0].n).toBe('0');
    // ...and a stored all-empty object stays repairable by a populated answer.
    await dataSource.query(
      `UPDATE assets SET "dnsRecords" = $1::json WHERE "targetId" = $2 AND value = $3`,
      [JSON.stringify(emptyDns), rootTargetId, api],
    );
    await dataAdapter.upsertAssetsByTargetId(rootTargetId, [
      { value: api, dnsRecords: { A: ['198.51.100.21'] } },
    ]);
    const filled: Array<{ dnsRecords: Record<string, string[]> | null }> =
      await dataSource.query(
        `SELECT "dnsRecords" FROM assets WHERE "targetId" = $1 AND value = $2`,
        [rootTargetId, api],
      );
    expect(filled[0].dnsRecords).toEqual({ A: ['198.51.100.21'] });
    const facets: Array<{ n: string }> = await dataSource.query(
      `SELECT count(*)::text AS n FROM dns_records dr
        JOIN assets a ON a.id = dr."assetId"
       WHERE a."targetId" = $1 AND a.value = $2`,
      [rootTargetId, api],
    );
    expect(facets[0].n).toBe('1');

    // Give the known host a service so it enters the IP tab / geo facets.
    await dataSource.query(
      `INSERT INTO asset_services (value, port, "assetId") VALUES ($1, 443, $2)`,
      [`known.${root}`, knownAsset],
    );
    const tab = await assets.getIpAssets(
      listQuery({
        filter: {
          logic: 'and',
          items: [{ field: 'country', op: 'eq', value: 'US' }],
        },
      }),
      workspaceId,
    );
    expect(tab.data.map((row) => row.ip)).toContain(KNOWN_IP);

    // The import starts the resolve-only workflow for the target's hosts.
    // E2E has no node-mode worker, so connector jobs cannot dispatch; the run
    // itself (and its target scope) proves the import event reached the runner.
    const runs = await waitForResolutionRun();
    expect(runs).toHaveLength(1);
    expect(runs[0].scope.targetIds).toContain(rootTargetId);
    // Only accepted host assets are resolved; the target's primary host and
    // other existing assets are not part of this run.
    expect(runs[0].scope.assetIds).toEqual([
      results[0].assetId,
      results[1].assetId,
      results[2].assetId,
    ]);
    expect(Object.keys(runs[0].steps)).toContain('resolve_hosts');
    const workflowRows: Array<{
      name: string;
      content: { jobs: Record<string, unknown> };
    }> = await dataSource.query(
      `SELECT name, content FROM workflows
        WHERE "workspaceId" = $1 AND "filePath" = 'known_host_resolution.yaml'`,
      [workspaceId],
    );
    expect(workflowRows).toHaveLength(1);
    expect(workflowRows[0].content.jobs.resolve_hosts).toMatchObject({
      run: 'dnsx',
      input: ['host'],
    });
  });

  it('treats the target apex as existing, not covered by itself', async () => {
    const res = await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host: root }] })
      .expect(201);
    expect(res.body.results[0]).toMatchObject({
      status: 'existing',
      host: root,
      assetId: expect.any(String),
    });
  });

  it('matches a canonical hostname against an asset stored with target casing', async () => {
    const mixed = `Mixed-${Date.now()}.Example.COM`;
    const created = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: [{ value: mixed, type: 'DOMAIN' }] })
      .expect(201);
    const mixedTargetId = created.body.created[0].id as string;
    const lower = mixed.toLowerCase();
    const res = await request(server)
      .post(`/api/targets/${mixedTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host: lower }] })
      .expect(201);
    expect(res.body.results[0]).toMatchObject({
      status: 'existing',
      host: lower,
    });
    const rows: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM assets WHERE "targetId" = $1`,
      [mixedTargetId],
    );
    expect(rows).toHaveLength(1);
  });

  it('re-enables a disabled existing asset so it is included in the resolve scope', async () => {
    const host = `disabled.${root}`;
    const id = randomUUID();
    await dataSource.query(
      `INSERT INTO assets (id, value, "targetId", "isPrimary", "isEnabled", "workspaceId")
       VALUES ($1, $2, $3, false, false, $4)`,
      [id, host, rootTargetId, workspaceId],
    );
    const res = await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host }] })
      .expect(201);
    expect(res.body.results[0]).toMatchObject({
      status: 'existing',
      assetId: id,
    });
    const rows: Array<{ isEnabled: boolean }> = await dataSource.query(
      `SELECT "isEnabled" FROM assets WHERE id = $1`,
      [id],
    );
    expect(rows[0].isEnabled).toBe(true);
    let latest: Array<{ scope: { assetIds?: string[] } }> = [];
    for (let i = 0; i < 30; i++) {
      latest = await waitForResolutionRun();
      if (latest[0]?.scope.assetIds?.includes(id)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(latest[0]?.scope.assetIds).toContain(id);
  });

  it('is idempotent and only accepts DOMAIN targets', async () => {
    const api = `api.${root}`;
    const res = await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host: api }] })
      .expect(201);
    expect(res.body.results).toEqual([
      expect.objectContaining({ status: 'existing', host: api }),
    ]);

    const ipTarget = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: [{ value: '9.9.9.9', type: 'IP' }] })
      .expect(201);
    await request(server)
      .post(`/api/targets/${ipTarget.body.created[0].id}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host: `x.${root}` }] })
      .expect(400);

    // Nested arrays must be rejected by validation, never reach the normalizer
    // and produce a 500.
    await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [[]] })
      .expect(400);
  });

  it('does not queue another resolve run for an asset with a pending resolve job, but ignores a pending port scan', async () => {
    const [dnsx]: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM tools WHERE name = 'dnsx'`,
    );
    const [naabu]: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM tools WHERE name = 'naabu'`,
    );
    const [apiAsset]: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM assets WHERE "targetId" = $1 AND value = $2`,
      [rootTargetId, `api.${root}`],
    );
    const [webAsset]: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM assets WHERE "targetId" = $1 AND value = $2`,
      [rootTargetId, `web.${root}`],
    );
    await dataSource.query(
      `INSERT INTO jobs ("assetId", "toolId", category, status)
       VALUES ($1, $2, 'subdomains', 'pending')`,
      [apiAsset.id, dnsx.id],
    );
    // A pending Naabu port scan also takes `host`, but it is not a resolver.
    await dataSource.query(
      `INSERT INTO jobs ("assetId", "toolId", category, status)
       VALUES ($1, $2, 'ports_scanner', 'pending')`,
      [webAsset.id, naabu.id],
    );
    // The service emits the target event synchronously before returning; spy
    // on the emitter so a regression cannot pass before an async listener runs.
    const emitter = app.app.get(EventEmitter2);
    const emitSpy = jest.spyOn(emitter, 'emit');
    const res = await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host: `api.${root}` }] })
      .expect(201);
    const importEvents = emitSpy.mock.calls.filter(
      ([event]) => event === KNOWN_ASSETS_IMPORT_EVENT,
    ).length;
    emitSpy.mockRestore();
    expect(res.body.results[0].status).toBe('existing');
    expect(importEvents).toBe(0);

    // web's pending Naabu job must not suppress its DNS resolution.
    const webRes = await request(server)
      .post(`/api/targets/${rootTargetId}/assets/import`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ items: [{ host: `web.${root}` }] })
      .expect(201);
    expect(webRes.body.results[0].status).toBe('existing');
    let latest: Array<{ steps: Record<string, unknown>; scope: { assetIds?: string[] } }> = [];
    for (let i = 0; i < 30; i++) {
      latest = await waitForResolutionRun();
      if (latest[0]?.scope.assetIds?.includes(webAsset.id)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(latest[0]?.scope.assetIds).toEqual([webAsset.id]);
  });

  it('reconciles concurrent imports of the same new hostname', async () => {
    const race = `race.${root}`;
    const send = () =>
      request(server)
        .post(`/api/targets/${rootTargetId}/assets/import`)
        .set('Cookie', cookie)
        .set('X-Workspace-Id', workspaceId)
        .send({ items: [{ host: race, ip: RACE_IP }] });

    const [first, second] = await Promise.all([send().expect(201), send().expect(201)]);
    const rows = [first.body.results[0], second.body.results[0]] as Array<{
      status: string;
      assetId: string;
    }>;
    expect(rows.map((row) => row.status).sort()).toEqual([
      'created',
      'existing',
    ]);
    expect(rows[0].assetId).toBe(rows[1].assetId);

    const assets: Array<{ id: string }> = await dataSource.query(
      `SELECT id FROM assets WHERE "targetId" = $1 AND value = $2`,
      [rootTargetId, race],
    );
    expect(assets).toEqual([{ id: rows[0].assetId }]);
    const observations: Array<{ ip: string }> = await dataSource.query(
      `SELECT host(ip) AS ip FROM ip_observations
        WHERE "assetId" = $1 AND source = 'known_ip'`,
      [rows[0].assetId],
    );
    expect(observations).toEqual([{ ip: RACE_IP }]);
  });
});
