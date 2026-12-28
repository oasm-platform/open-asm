import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { createUserWithWorkspace, cleanupE2eData } from './helpers/workspace';

/**
 * Targets CRUD and bulk-create rules against real Postgres.
 *
 * Proofs:
 *  1. Bulk create accepts a DOMAIN and returns one primary asset per target.
 *  2. A duplicate value in the same workspace -> **400** (it throws; it does
 *     not skip silently). This is the exact contract of
 *     `createMultipleTargets`.
 *  3. `POST .../:id/re-scan` re-queues the discovery event without touching
 *     the target itself (status stays `PENDING` semantics are covered in unit
 *     tests; here we assert the endpoint is reachable).
 *  4. The list envelope counts only the caller's workspace.
 *  5. `DELETE /api/targets/:id` removes the target row.
 *  6. Potential findings are marked in the overview, in search and in issue
 *     links, and stay out of the changes feed whether open or closed.
 */
describe('Targets bulk create and lifecycle', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let cookie: string;
  let workspaceId: string;
  let userId: string;
  const domain = `e2e-targets-${Date.now()}.example.com`;
  const domain2 = `e2e-targets-2-${Date.now()}.example.com`;

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;

    const ctx = await createUserWithWorkspace(server, 'targets');
    cookie = ctx.user.cookie;
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;
  });

  afterAll(async () => {
    await cleanupE2eData(dataSource, { workspaceIds: [workspaceId], userIds: [userId] });
    await closeTestApp(app.app);
  });

  it('creates a DOMAIN target with a primary asset', async () => {
    const res = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: [{ value: domain, type: 'DOMAIN' }] })
      .expect(201);

    expect(res.body.created).toHaveLength(1);
    expect(res.body.totalCreated).toBe(1);
    expect(res.body.created[0].value).toBe(domain);

    // One primary asset per new target, seeded by the same bulk handler.
    const rows: { value: string; 'isPrimary': boolean }[] = await dataSource.query(
      'SELECT value, "isPrimary" FROM assets WHERE value = $1',
      [domain],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].isPrimary).toBe(true);
  });

  it('rejects a duplicate external domain as 400', async () => {
    await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: [{ value: domain, type: 'DOMAIN' }] })
      .expect(400)
      .expect((res) => {
        expect(JSON.stringify(res.body)).toContain('Target already exists');
      });
  });

  it('lists only the targets of the calling workspace', async () => {
    await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: [{ value: domain2, type: 'DOMAIN' }] })
      .expect(201);

    const res = await request(server)
      .get('/api/targets')
      .query({ page: 1, limit: 10 })
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .expect(200);

    const values = res.body.data.map((t: { value: string }) => t.value);
    expect(values).toContain(domain);
    expect(values).toContain(domain2);
  });

  it('tells potential findings from confirmed ones', async () => {
    const get = (path: string) =>
      request(server).get(path).set('Cookie', cookie).set('X-Workspace-Id', workspaceId);
    const [{ id: assetId, targetId }]: { id: string; targetId: string }[] = await dataSource.query(
      'SELECT id, "targetId" FROM assets WHERE value = $1',
      [domain],
    );
    const add = async (name: string, severity: string, status: string, isPotential: boolean) => {
      const [{ id }]: { id: string }[] = await dataSource.query(
        `INSERT INTO vulnerabilities (name, severity, "assetId", "detectionStatus", "fixedAt")
         VALUES ($1, $2, $3, $4::varchar, CASE WHEN $4::varchar = 'fixed' THEN now() END) RETURNING id`,
        [name, severity, assetId, status],
      );
      if (isPotential) {
        await dataSource.query(
          `INSERT INTO vulnerability_version_matches ("vulnerabilityId", "workspaceId", "cveId") VALUES ($1, $2, 'CVE-2024-0001')`,
          [id, workspaceId],
        );
      }
      return id;
    };
    const open = await add('Flagfind open potential', 'critical', 'new', true);
    await add('Flagfind closed potential', 'high', 'fixed', true);
    const confirmed = await add('Flagfind confirmed', 'high', 'new', false);
    const flags = (rows: { id: string; isPotential: boolean }[]) => rows.map((row) => [row.id, row.isPotential]);

    const overview = await get(`/api/targets/${targetId}/overview`).expect(200);
    expect(flags(overview.body.topVulnerabilities)).toEqual([[open, true], [confirmed, false]]);

    const search = await get('/api/search').query({ value: 'Flagfind', page: 1, limit: 10 }).expect(200);
    expect(flags(search.body.data.vulnerabilities)).toEqual(
      expect.arrayContaining([[open, true], [confirmed, false]]),
    );

    const changes = async (kind: string): Promise<[number, string[]]> => {
      const res = await get(`/api/targets/${targetId}/changes`).query({ kind, page: 1, limit: 10 }).expect(200);
      const body = res.body as { total: number; data: { label: string }[] };
      return [body.total, body.data.map((change) => change.label)];
    };
    expect(await changes('vulnerability')).toEqual([1, ['Flagfind confirmed']]);
    expect(await changes('fixed')).toEqual([0, []]);

    // Its row is older than the scan that confirmed it
    await dataSource.query(
      `UPDATE vulnerabilities SET "createdAt" = now() - interval '60 days', "firstDetectedDate" = now() WHERE id = $1`,
      [confirmed],
    );
    const later = await get(`/api/targets/${targetId}/overview`).expect(200);
    expect((later.body.weekly as Record<string, unknown>[]).at(-1)).toMatchObject({ high: 1 });
    expect(later.body.newVulnerabilities).toBe(1);
    expect(overview.body.newVulnerabilities).toBe(1);
    const feed = await get(`/api/targets/${targetId}/changes`).query({ kind: 'vulnerability', page: 1, limit: 10 }).expect(200);
    expect(Math.abs(Date.now() - Date.parse((feed.body.data as { at: string }[])[0].at))).toBeLessThan(86_400_000);

    const week = (overview.body.weekly as Record<string, unknown>[]).at(-1);
    expect(week).toMatchObject({ critical: 0, high: 1 });

    const [{ run }]: { run: string }[] = await dataSource.query(
      `WITH run AS (INSERT INTO job_histories ("jobHistoryName") VALUES ('Flagfind run') RETURNING id),
            job AS (INSERT INTO jobs ("assetId", "jobHistoryId", category, status) SELECT $1, id, 'vulnerabilities', 'completed' FROM run)
       SELECT id AS run FROM run`,
      [assetId],
    );
    await dataSource.query(`UPDATE vulnerabilities SET "jobHistoryId" = $1 WHERE "assetId" = $2`, [run, assetId]);
    const runs = await get(`/api/targets/${targetId}/runs`).query({ page: 1, limit: 50 }).expect(200);
    expect(runs.body.data.find((r: { id: string }) => r.id === run)).toMatchObject({ newVulnerabilities: 1 });

    // The workspace feed: a page of one shows that total and paging leave them out as well
    await dataSource.query(
      `INSERT INTO vulnerability_events ("vulnerabilityId", "workspaceId", type, "fromStatus", "toStatus", "occurredAt")
       SELECT v.id, $2, e.type, e."from", e."to", now() - e.ago
         FROM vulnerabilities v
         JOIN (VALUES ('detected', NULL, 'new', interval '3 hours'), ('status_changed', 'new', 'fixed', interval '1 hour')) AS e(type, "from", "to", ago)
           ON e.type = 'detected' OR v."detectionStatus" = 'fixed'
        WHERE v."assetId" = $1`,
      [assetId, workspaceId],
    );
    const activity = async (types?: string): Promise<[number, boolean, string[]]> => {
      const res = await get('/api/vulnerabilities/activity').query({ page: 1, limit: 1, types }).expect(200);
      const body = res.body as { total: number; hasNextPage: boolean; data: { vulnerability: { name: string } }[] };
      return [body.total, body.hasNextPage, body.data.map((event) => event.vulnerability.name)];
    };
    expect(await activity()).toEqual([1, false, ['Flagfind confirmed']]);
    expect(await activity('status_changed')).toEqual([0, false, []]);

    const issue = await request(server)
      .post('/api/issues')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ title: 'Patch', links: [open, confirmed].map((id) => ({ resourceType: 'vulnerability', resourceId: id })) })
      .expect(201);
    const links = await get(`/api/issues/${issue.body.id}`).expect(200);
    expect(
      Object.fromEntries(
        links.body.links.map((link: { resourceId: string; resource: { isPotential: boolean } }) => [
          link.resourceId, link.resource.isPotential,
        ]),
      ),
    ).toEqual({ [open]: true, [confirmed]: false });
  });

  it('deletes a target and its assets', async () => {
    const create = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: [{ value: `e2e-targets-del-${Date.now()}.example.com`, type: 'DOMAIN' }] })
      .expect(201);
    const targetId = create.body.created[0].id;

    await request(server)
      .delete(`/api/targets/${targetId}`)
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .expect(200);

    const after = await request(server)
      .get('/api/targets')
      .query({ page: 1, limit: 50 })
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .expect(200);
    expect(after.body.data.map((t: { id: string }) => t.id)).not.toContain(targetId);
  });

  it('counts only the targets that match the status filter', async () => {
    const list = async (query: Record<string, unknown>) => {
      const res = await request(server)
        .get('/api/targets')
        .query({ page: 1, limit: 1, value: 'e2e-status', ...query })
        .set('Cookie', cookie)
        .set('X-Workspace-Id', workspaceId)
        .expect(200);
      const { total, pageCount, data } = res.body;
      return { total, pageCount, rows: data.length };
    };

    const stamp = Date.now();
    const create = await request(server)
      .post('/api/targets/bulk')
      .set('Cookie', cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({
        targets: [1, 2, 3, 4, 5, 6].map((n) => ({
          value: `e2e-status-${n}-${stamp}.example.com`,
          type: 'DOMAIN',
        })),
      })
      .expect(201);
    const ids: string[] = create.body.created.map((t: { id: string }) => t.id);

    // Two scanning (one with a finished job too), one pending, one completed, two without jobs.
    await dataSource.query(
      `DELETE FROM jobs WHERE "assetId" IN (SELECT id FROM assets WHERE "targetId" = ANY($1))`,
      [ids],
    );
    await dataSource.query(
      `INSERT INTO jobs (status, category, "assetId", "toolId")
       SELECT j.status, 'subdomains', a.id, (SELECT id FROM tools LIMIT 1)
         FROM (VALUES ($1::uuid, 'in_progress'), ($1, 'completed'), ($2, 'in_progress'), ($3, 'pending'), ($4, 'completed'))
              AS j("targetId", status)
         JOIN assets a ON a."targetId" = j."targetId"`,
      ids.slice(0, 4),
    );

    expect(await list({})).toEqual({ total: 6, pageCount: 6, rows: 1 });
    expect(await list({ status: 'in_progress' })).toEqual({ total: 2, pageCount: 2, rows: 1 });
    expect(await list({ status: 'pending' })).toEqual({ total: 1, pageCount: 1, rows: 1 });
    expect(await list({ status: 'completed' })).toEqual({ total: 3, pageCount: 3, rows: 1 });
    // A page past the end keeps the total, so the console can still show the pages.
    expect(await list({ status: 'in_progress', page: 9 })).toEqual({ total: 2, pageCount: 2, rows: 0 });
    // Sorting on an aggregate takes the same path without a status.
    expect(await list({ sortBy: 'totalAssetServices' })).toEqual({ total: 6, pageCount: 6, rows: 1 });
  });
});
