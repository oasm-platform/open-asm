import * as request from 'supertest';
import type { DataSource } from 'typeorm';
import { DataAdapterService } from '../src/modules/data-adapter/data-adapter.service';
import type { AssetHistoryEventDto, AssetHistoryListResponseDto } from '../src/modules/assets/dto/asset-history.dto';
import { JobRetentionService } from '../src/modules/jobs-registry/job-retention.service';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { wsHeaders } from './helpers/auth';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * The timeline of one host, over HTTP and against real Postgres. Ports and
 * probes go through the real ingest, so the spec fails when that changes shape.
 *
 * Proofs:
 *  1. Ports, website, certificate, IP, finding and issue changes are derived from stored scans.
 *     A potential finding (version match only) is left out.
 *  2. Category filter, paging and the informational findings switch.
 *  3. Another workspace gets a 404.
 *  4. A potential finding starts at the merge that confirms it, without its past as a version match.
 */
describe('Asset history (e2e)', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let dataSource: DataSource;
  type Context = Awaited<ReturnType<typeof createUserWithWorkspace>>;
  let owner: Context;
  let stranger: Context;
  let assetId: string;
  const host = `history-${Date.now()}.example.com`;

  const one = async (sql: string, params: unknown[]): Promise<string> =>
    (await dataSource.query<{ id: string }[]>(sql, params))[0].id;

  const get = (query = '', as: Context = owner) =>
    request(app.server)
      .get(`/api/assets/${assetId}/history?limit=100${query}`)
      .set(wsHeaders(as.user.cookie, as.workspace.id));

  const events = async (query = ''): Promise<AssetHistoryEventDto[]> =>
    ((await get(query).expect(200)).body as { data: AssetHistoryEventDto[] }).data;

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;
    const ingest = app.app.get(DataAdapterService, { strict: false });
    owner = await createUserWithWorkspace(app.server, 'history');
    stranger = await createUserWithWorkspace(app.server, 'history-other');
    const workspaceId = owner.workspace.id;

    const targetId = await one(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [host, workspaceId],
    );
    assetId = await one(
      `INSERT INTO assets (value, "targetId", "createdAt") VALUES ($1, $2, now() - interval '40 days') RETURNING id`,
      [host, targetId],
    );
    const workflowId = await one(`SELECT id FROM workflows WHERE "workspaceId" = $1 LIMIT 1`, [workspaceId]);

    const run = async (daysAgo: number, ports: number[], http?: Record<string, unknown>) => {
      const runId = await one(`INSERT INTO job_histories ("workflowId") VALUES ($1) RETURNING id`, [workflowId]);
      const job = { asset: { id: assetId, value: host, target: { id: targetId } }, jobHistory: { id: runId } };
      await ingest.portsScanner({ data: ports, job } as never);
      if (http) {
        const serviceId = await one(`SELECT id FROM asset_services WHERE "assetId" = $1 AND port = 443`, [assetId]);
        await ingest.httpResponses({
          data: http,
          job: { ...job, assetServiceId: serviceId, assetService: { id: serviceId, workspaceId } },
        } as never);
      }
      for (const table of ['ports', 'http_responses']) {
        await dataSource.query(
          `UPDATE ${table} SET "createdAt" = now() - make_interval(days => $2) WHERE "jobHistoryId" = $1`,
          [runId, daysAgo],
        );
      }
      return runId;
    };
    const site = (title: string, nginx: string, fingerprint: string, ip: string) => ({
      failed: false,
      status_code: 200,
      title,
      webserver: 'nginx',
      tech: [`Nginx:${nginx}`],
      a: [ip],
      tls: { subject_cn: host, issuer_org: ['Test CA'], not_after: '2030-01-01T00:00:00Z', fingerprint_hash: { sha256: fingerprint } },
    });
    await run(30, [443], site('Shop', '1.24', 'aa', '192.0.2.1'));
    await run(20, [443, 8443], site('Shop', '1.26', 'aa', '192.0.2.1'));
    await run(10, [443], site('Shop', '1.26', 'bb', '192.0.2.9'));
    // Cancelled after it had stored its first ports: it does not close 443.
    await dataSource.query(
      `INSERT INTO jobs ("assetId", "jobHistoryId", category, status) VALUES ($1, $2, 'ports_scanner', 'cancelled')`,
      [assetId, await run(5, [8080])],
    );

    const finding = (name: string, severity: string, cveId: string[] | null) =>
      one(
        `INSERT INTO vulnerabilities (name, severity, "cveId", ports, "assetId", fingerprint, "firstDetectedDate")
         VALUES ($1, $2, $3, '{443}', $4, $5, now() - interval '19 days') RETURNING id`,
        [name, severity, cveId, assetId, `${host}-${name}`],
      );
    const cve = await finding('Log4Shell', 'critical', ['CVE-2021-44228']);
    await finding('Nginx detected', 'info', null);
    // Raised from a detected version only, so it stays out of the timeline.
    const potential = await finding('Nginx 1.26 may be affected', 'high', ['CVE-2024-7347']);
    await dataSource.query(
      `INSERT INTO vulnerability_version_matches ("vulnerabilityId", "workspaceId", "cveId") VALUES ($1, $2, 'CVE-2024-7347')`,
      [potential, workspaceId],
    );
    await dataSource.query(
      `INSERT INTO vulnerability_events ("vulnerabilityId", "workspaceId", type, "toStatus", "occurredAt")
       VALUES ($1, $2, 'detected', 'new', now() - interval '19 days'),
              ($1, $2, 'status_changed', 'fixed', now() - interval '9 days')`,
      [cve, workspaceId],
    );
    const created = await request(app.server)
      .post('/api/issues')
      .set(wsHeaders(owner.user.cookie, workspaceId))
      .send({ title: 'Patch it', links: [{ resourceType: 'vulnerability', resourceId: cve }] })
      .expect(201);
    await request(app.server)
      .patch(`/api/issues/${(created.body as { id: string }).id}/status`)
      .set(wsHeaders(owner.user.cookie, workspaceId))
      .send({ status: 'resolved', resolution: 'fixed' })
      .expect(200);
  });

  afterAll(async () => {
    await cleanupE2eData(dataSource, {
      workspaceIds: [owner.workspace.id, stranger.workspace.id],
      userIds: [owner.user.userId, stranger.user.userId],
    });
    await closeTestApp(app.app);
  });

  it('derives the timeline from the stored scans, newest first', async () => {
    const list = await events();
    expect(list.map((e) => e.at)).toEqual(list.map((e) => e.at).sort().reverse());

    const of = (category: string) =>
      list
        .filter((e) => String(e.category) === category)
        .reverse()
        .map((e) => [e.kind, ...e.ports, ...e.changes.map((c) => `${c.from} > ${c.to}`)]);
    expect(of('host')).toEqual([['host_discovered']]);
    expect(of('port')).toEqual([['port_opened', 443], ['port_opened', 8443], ['port_closed', 8443], ['port_opened', 8080]]);
    expect(of('website')).toEqual([
      ['website_found', 443, 'null > 200', 'null > Shop', 'null > nginx', 'null > Nginx 1.24'],
      ['website_changed', 443, 'Nginx 1.24 > Nginx 1.26'],
    ]);
    const nginx = list.flatMap((e) => e.changes).find((c) => c.to === 'Nginx 1.26');
    expect(nginx?.technology).toMatchObject({
      name: 'Nginx',
      iconUrl: expect.stringContaining('/api/static/technologies/') as string,
      website: expect.stringContaining('nginx.org') as string,
    });
    expect(of('certificate')[1]).toEqual(['certificate_changed', 443, 'aa > bb']);
    expect(of('ip')).toEqual([['ip_changed', 'null > 192.0.2.1'], ['ip_changed', '192.0.2.1 > 192.0.2.9']]);
    expect(of('vulnerability')).toEqual([['vulnerability_found', 443], ['vulnerability_gone', 443]]);
    expect(of('issue')).toEqual([['issue_created'], ['issue_status_changed', 'open > resolved']]);

    const gone = list.find((e) => String(e.kind) === 'vulnerability_gone');
    expect(gone).toMatchObject({ goneReason: 'host_answered', vulnerability: { cveIds: ['CVE-2021-44228'] } });
  });

  it('filters, pages and shows informational findings on request', async () => {
    expect((await events('&category=port')).map((e) => e.kind)).toHaveLength(4);
    expect(await events('&category=vulnerability&includeInfo=true')).toHaveLength(3);

    const all = await events();
    const paged: AssetHistoryEventDto[] = [];
    let cursor: string | null = null;
    do {
      const { body } = await request(app.server)
        .get(`/api/assets/${assetId}/history`)
        .query({ limit: 3, ...(cursor && { cursor }) })
        .set(wsHeaders(owner.user.cookie, owner.workspace.id))
        .expect(200);
      const page = body as AssetHistoryListResponseDto;
      expect(page.data.length).toBeGreaterThan(0);
      paged.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    expect(paged).toEqual(all);
    await get('&cursor=nonsense').expect(400);
    // An empty cursor is the first page.
    expect((await get('&cursor=').expect(200)).body).toEqual((await get().expect(200)).body);
  });

  it('keeps the ports of a cancelled scan open after its jobs are pruned', async () => {
    const before = await events('&category=port');
    // A finished job of another run, as old as the cancelled one.
    const completed = await one(
      `INSERT INTO jobs ("assetId", "jobHistoryId", category, status)
       SELECT "assetId"::uuid, "jobHistoryId", 'ports_scanner', 'completed' FROM ports
        WHERE "assetId" = $1::text ORDER BY "createdAt" LIMIT 1 RETURNING id`,
      [assetId],
    );
    await dataSource.query(`UPDATE jobs SET "createdAt" = now() - interval '200 days' WHERE "assetId" = $1`, [assetId]);

    await app.app.get(JobRetentionService, { strict: false }).pruneExpiredJobs();

    const left = await dataSource.query<{ id: string; status: string }[]>(
      `SELECT id, status FROM jobs WHERE "assetId" = $1`,
      [assetId],
    );
    expect(left.map((job) => job.id)).not.toContain(completed);
    expect(left.map((job) => job.status)).toEqual(['cancelled']);
    expect(await events('&category=port')).toEqual(before);
  });

  it('starts a potential finding at the merge that confirms it', async () => {
    const insert = (name: string, reviewStatus: string, detectionStatus: string) =>
      one(
        `INSERT INTO vulnerabilities (name, severity, "assetId", fingerprint, "reviewStatus", "detectionStatus", "firstDetectedDate")
         VALUES ($1, 'high', $2, $3, $4, $5, now() - interval '18 days') RETURNING id`,
        [name, assetId, `${host}-${name}`, reviewStatus, detectionStatus],
      );
    const potential = await insert('Apache may be affected', 'approved', 'fixed');
    const proposal = await insert('Apache is affected', 'pending_review', 'new');
    await dataSource.query(
      `INSERT INTO vulnerability_version_matches ("vulnerabilityId", "workspaceId", "cveId") VALUES ($1, $2, 'CVE-2021-41773')`,
      [potential, owner.workspace.id],
    );
    await dataSource.query(
      `INSERT INTO vulnerability_events ("vulnerabilityId", "workspaceId", type, "toStatus", "occurredAt")
       VALUES ($1, $2, 'detected', 'new', now() - interval '18 days'),
              ($1, $2, 'status_changed', 'fixed', now() - interval '8 days')`,
      [potential, owner.workspace.id],
    );
    const shown = async () =>
      (await events('&category=vulnerability')).filter((e) => e.vulnerability?.id === potential);
    expect(await shown()).toEqual([]);

    const before = Date.now();
    await request(app.server)
      .post(`/api/vulnerabilities/${proposal}/review/merge`)
      .set(wsHeaders(owner.user.cookie, owner.workspace.id))
      .send({ targetVulnerabilityId: potential })
      .expect((res) => expect([200, 201]).toContain(res.status));

    const [found, ...older] = await shown();
    expect(older).toEqual([]);
    expect(found.kind).toBe('vulnerability_found');
    expect(new Date(found.at).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('hides the host from another workspace', async () => {
    await get('', stranger).expect(404);
  });
});
