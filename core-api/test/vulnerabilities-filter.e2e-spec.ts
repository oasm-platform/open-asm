import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * The vulnerability filter tree (`GET /api/vulnerabilities?filter=<json>`)
 * against real Postgres: every field and operator the schema allows, the
 * nullary exists/missing ops over NULL *and* empty values, NULL-safe
 * negation, `created` date bounds with time zones, the `status` field versus
 * the legacy `status` param, `q` LIKE escaping, tenant isolation, and
 * malformed input rejected with 400 instead of a 500.
 *
 * Seeded findings of workspace A (rows are inserted directly, so every
 * nullable column can be NULL or empty on purpose):
 *
 *   R1 approved/active      overdue, every column set
 *   R2 approved/new         every nullable column NULL
 *   R3 approved/resurfaced  empty arrays and empty strings
 *   R4 approved/fixed       past due, but not open
 *   R5 approved/active      dismissed (no expiry)
 *   R6 approved/new         dismissal expired, so open and overdue
 *   R7 pending_review       AI proposal
 *   R8 rejected             AI proposal
 */
describe('Vulnerability filter tree (e2e)', () => {
  jest.setTimeout(180_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let headers: Record<string, string>;
  let otherHeaders: Record<string, string>;
  let searchHeaders: Record<string, string>;
  const ids = { workspaceIds: [] as string[], userIds: [] as string[] };
  const stamp = Date.now();
  const hostA = `vf-a-${stamp}.example.com`;
  const hostB = `vf-b-${stamp}.example.com`;
  let targetA: string;
  let targetB: string;
  let sessionTimeZone: string;

  const PAST = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const APPROVED = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
  const OPEN = ['R1', 'R2', 'R3', 'R6'];
  const DROP = `x'; DROP TABLE vulnerabilities;-- y`;

  interface Seed {
    name: string;
    severity: string;
    tags?: string[] | null;
    ip?: string | null;
    ports?: string[] | null;
    cve?: string[] | null;
    cwe?: string[] | null;
    url?: string | null;
    tool?: string | null;
    cvss?: number | null;
    epss?: number | null;
    discoveredBy: string;
    created?: string | null;
    detection: string;
    review?: string;
    dueAt?: string | null;
  }

  const insertOne = async (sql: string, params: unknown[]): Promise<string> => {
    const rows: { id: string }[] = await dataSource.query(sql, params);
    return rows[0].id;
  };

  const toolId = async (name: string): Promise<string> =>
    insertOne(`SELECT id FROM tools WHERE name = $1 LIMIT 1`, [name]);

  const seedAsset = async (workspaceId: string, host: string) => {
    const targetId = await insertOne(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [host, workspaceId],
    );
    const assetId = await insertOne(
      `INSERT INTO assets (value, "targetId", "isPrimary") VALUES ($1, $2, true) RETURNING id`,
      [host, targetId],
    );
    return { targetId, assetId };
  };

  const seedVuln = (assetId: string, s: Seed): Promise<string> =>
    insertOne(
      `INSERT INTO vulnerabilities
         (name, "assetId", "toolId", severity, tags, "ipAddress", ports, "cveId", "cweId", "affectedUrl",
          "cvssScore", "epssScore", "discoveredBy", "firstDetectedDate", "detectionStatus", "reviewStatus", "dueAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING id`,
      [
        s.name, assetId, s.tool ?? null, s.severity, s.tags ?? null, s.ip ?? null, s.ports ?? null,
        s.cve ?? null, s.cwe ?? null, s.url ?? null, s.cvss ?? null, s.epss ?? null, s.discoveredBy,
        s.created ?? null, s.detection, s.review ?? 'approved', s.dueAt ?? null,
      ],
    );

  const get = (query: Record<string, unknown>, hdrs = headers) =>
    request(server).get('/api/vulnerabilities').query({ limit: 100, ...query }).set(hdrs);

  /** Sorted names of the list; fails with the response body on a non-200. */
  const names = async (
    filter?: unknown,
    extra: Record<string, unknown> = {},
    hdrs = headers,
  ): Promise<string[]> => {
    const res = await get(
      { ...extra, ...(filter === undefined ? {} : { filter: JSON.stringify(filter) }) },
      hdrs,
    );
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
    return (res.body as { data: { name: string }[] }).data.map((v) => v.name).sort();
  };

  const and = (...items: unknown[]) => ({ logic: 'and', items });
  const or = (...items: unknown[]) => ({ logic: 'or', items });
  const cond = (field: string, op: string, value?: string | string[]) =>
    value === undefined ? { field, op } : { field, op, value };

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;

    const a = await createUserWithWorkspace(server, 'vuln-filter-a');
    const b = await createUserWithWorkspace(server, 'vuln-filter-b');
    const q = await createUserWithWorkspace(server, 'vuln-filter-q');
    headers = a.headers;
    otherHeaders = b.headers;
    searchHeaders = q.headers;
    ids.workspaceIds.push(a.workspace.id, b.workspace.id, q.workspace.id);
    ids.userIds.push(a.user.userId, b.user.userId, q.user.userId);

    const [{ TimeZone }]: { TimeZone: string }[] = await dataSource.query('SHOW TimeZone');
    sessionTimeZone = TimeZone;

    const nuclei = await toolId('nuclei');
    const httpx = await toolId('httpx');

    const seededA = await seedAsset(a.workspace.id, hostA);
    targetA = seededA.targetId;
    const assetA = seededA.assetId;
    await seedVuln(assetA, {
      name: 'R1', severity: 'high', tags: ['sqli', 'web%app'], ip: '192.0.2.1', ports: ['443', '8443'],
      cve: ['CVE-2024-1111'], cwe: ['CWE-89'], url: 'https://a.test/x?id=1', tool: nuclei, cvss: 9.8, epss: 0.5,
      discoveredBy: 'tool', created: '2026-03-10T12:00:00Z', detection: 'active', dueAt: PAST,
    });
    await seedVuln(assetA, {
      name: 'R2', severity: 'low', discoveredBy: 'manual', detection: 'new',
    });
    await seedVuln(assetA, {
      name: 'R3', severity: 'medium', tags: [], ip: '', ports: [], cve: [], cwe: [], url: '',
      discoveredBy: 'ai_tool', created: '2026-03-11T00:00:00Z', detection: 'resurfaced', dueAt: FUTURE,
    });
    await seedVuln(assetA, {
      name: 'R4', severity: 'critical', tags: ['xss'], ip: '198.51.100.7', ports: ['80'], cve: ['CVE-2023-2222'],
      cwe: ['CWE-79'], url: 'https://b.test/100%_off', tool: httpx, cvss: 5, epss: 0.01, discoveredBy: 'tool',
      created: '2026-03-09T23:59:59.999Z', detection: 'fixed', dueAt: PAST,
    });
    const r5 = await seedVuln(assetA, {
      name: 'R5', severity: 'info', tags: ['xss'], ip: '192.0.2.1', cwe: ['CWE-79'], tool: nuclei,
      discoveredBy: 'manual', created: '2026-01-01T00:00:00Z', detection: 'active', dueAt: PAST,
    });
    const r6 = await seedVuln(assetA, {
      name: 'R6', severity: 'high', tags: ['sqli', 'web_app'], ports: ['443'], cve: ['CVE-2024-3333'],
      url: 'https://a.test/y', tool: nuclei, cvss: 7, discoveredBy: 'tool', created: '2026-03-10T12:00:00.001Z',
      detection: 'new', dueAt: PAST,
    });
    await seedVuln(assetA, {
      name: 'R7', severity: 'high', tags: ['sqli'], discoveredBy: 'ai', detection: 'new', review: 'pending_review',
    });
    await seedVuln(assetA, {
      name: 'R8', severity: 'high', tags: ['xss'], discoveredBy: 'ai', detection: 'new', review: 'rejected',
    });
    await dataSource.query(
      `INSERT INTO vulnerability_dismissals ("vulnerabilityId", "userId", reason, "expiresAt")
       VALUES ($1, $3, 'wont_fix', NULL), ($2, $3, 'risk_accepted', now() - interval '1 day')`,
      [r5, r6, a.user.userId],
    );

    // Workspace B mirrors R1 and R2: any leak shows up in A's exact result sets.
    const seededB = await seedAsset(b.workspace.id, hostB);
    targetB = seededB.targetId;
    await seedVuln(seededB.assetId, {
      name: 'B1', severity: 'high', tags: ['sqli', 'web%app'], ip: '192.0.2.1', ports: ['443'],
      cve: ['CVE-2024-1111'], cwe: ['CWE-89'], url: 'https://a.test/x?id=1', tool: nuclei, cvss: 9.8,
      discoveredBy: 'tool', created: '2026-03-10T12:00:00Z', detection: 'active', dueAt: PAST,
    });
    await seedVuln(seededB.assetId, { name: 'B2', severity: 'low', discoveredBy: 'manual', detection: 'new' });

    // Workspace Q: names built for the `q` LIKE-escaping cases.
    const seededQ = await seedAsset(q.workspace.id, `vf-q-${stamp}.example.com`);
    for (const name of [
      'promo 100% off', 'promo 1000 off', 'snake a_b', 'snake axb', 'path C:\\dir', 'path C:/dir', DROP, "O'Brien",
    ]) {
      await seedVuln(seededQ.assetId, { name, severity: 'medium', discoveredBy: 'tool', detection: 'new' });
    }
  });

  afterAll(async () => {
    if (dataSource) await cleanupE2eData(dataSource, ids);
    await closeTestApp(app?.app);
  });

  type Case = [field: string, op: string, value: string | string[] | undefined, expected: string[]];

  describe('fields and operators (status=all: the approved findings R1-R6)', () => {
    const cases: Case[] = [
      // tag: R1 [sqli, web%app], R2 NULL, R3 {}, R4 [xss], R5 [xss], R6 [sqli, web_app]
      ['tag', 'exists', undefined, ['R1', 'R4', 'R5', 'R6']],
      ['tag', 'missing', undefined, ['R2', 'R3']],
      ['tag', 'missing', '', ['R2', 'R3']],
      ['tag', 'exists', '', ['R1', 'R4', 'R5', 'R6']],
      ['tag', 'eq', 'sqli', ['R1', 'R6']],
      ['tag', 'neq', 'sqli', ['R2', 'R3', 'R4', 'R5']],
      ['tag', 'in', ['xss', 'nope'], ['R4', 'R5']],
      ['tag', 'notIn', ['sqli', 'xss'], ['R2', 'R3']],
      ['tag', 'contains', 'web', ['R1', 'R6']],
      ['tag', 'contains', '%', ['R1']],
      ['tag', 'contains', '_', ['R6']],
      ['tag', 'contains', 'b%a', ['R1']],
      ['tag', 'contains', 'b_a', ['R6']],
      // cve: R1 [2024-1111], R2 NULL, R3 {}, R4 [2023-2222], R5 NULL, R6 [2024-3333]
      ['cve', 'exists', undefined, ['R1', 'R4', 'R6']],
      ['cve', 'missing', undefined, ['R2', 'R3', 'R5']],
      ['cve', 'eq', 'CVE-2024-1111', ['R1']],
      ['cve', 'neq', 'CVE-2024-1111', ['R2', 'R3', 'R4', 'R5', 'R6']],
      ['cve', 'in', ['CVE-2023-2222'], ['R4']],
      ['cve', 'notIn', ['CVE-2024-1111', 'CVE-2023-2222'], ['R2', 'R3', 'R5', 'R6']],
      ['cve', 'contains', '2024', ['R1', 'R6']],
      // cwe: R1 [89], R2 NULL, R3 {}, R4 [79], R5 [79], R6 NULL
      ['cwe', 'exists', undefined, ['R1', 'R4', 'R5']],
      ['cwe', 'missing', undefined, ['R2', 'R3', 'R6']],
      ['cwe', 'eq', 'CWE-79', ['R4', 'R5']],
      ['cwe', 'neq', 'CWE-79', ['R1', 'R2', 'R3', 'R6']],
      ['cwe', 'notIn', ['CWE-89'], ['R2', 'R3', 'R4', 'R5', 'R6']],
      ['cwe', 'contains', '79', ['R4', 'R5']],
      // port: R1 [443, 8443], R2 NULL, R3 {}, R4 [80], R5 NULL, R6 [443]
      ['port', 'exists', undefined, ['R1', 'R4', 'R6']],
      ['port', 'missing', undefined, ['R2', 'R3', 'R5']],
      ['port', 'eq', '443', ['R1', 'R6']],
      ['port', 'neq', '443', ['R2', 'R3', 'R4', 'R5']],
      ['port', 'in', ['80', '8443'], ['R1', 'R4']],
      ['port', 'notIn', ['80'], ['R1', 'R2', 'R3', 'R5', 'R6']],
      // ip: R1 192.0.2.1, R2 NULL, R3 '', R4 198.51.100.7, R5 192.0.2.1, R6 NULL
      ['ip', 'exists', undefined, ['R1', 'R4', 'R5']],
      ['ip', 'missing', undefined, ['R2', 'R3', 'R6']],
      ['ip', 'eq', '192.0.2.1', ['R1', 'R5']],
      ['ip', 'neq', '192.0.2.1', ['R2', 'R3', 'R4', 'R6']],
      ['ip', 'in', ['198.51.100.7'], ['R4']],
      ['ip', 'notIn', ['192.0.2.1', '198.51.100.7'], ['R2', 'R3', 'R6']],
      // affectedUrl: R1 a.test/x?id=1, R2 NULL, R3 '', R4 b.test/100%_off, R5 NULL, R6 a.test/y
      ['affectedUrl', 'exists', undefined, ['R1', 'R4', 'R6']],
      ['affectedUrl', 'missing', undefined, ['R2', 'R3', 'R5']],
      ['affectedUrl', 'eq', 'https://a.test/y', ['R6']],
      ['affectedUrl', 'neq', 'https://a.test/y', ['R1', 'R2', 'R3', 'R4', 'R5']],
      ['affectedUrl', 'in', ['https://a.test/y', 'https://b.test/100%_off'], ['R4', 'R6']],
      ['affectedUrl', 'notIn', ['https://a.test/y', 'https://b.test/100%_off'], ['R1', 'R2', 'R3', 'R5']],
      ['affectedUrl', 'contains', 'a.test', ['R1', 'R6']],
      ['affectedUrl', 'notContains', 'a.test', ['R2', 'R3', 'R4', 'R5']],
      ['affectedUrl', 'contains', '%', ['R4']],
      ['affectedUrl', 'contains', '_', ['R4']],
      ['affectedUrl', 'contains', '0%_o', ['R4']],
      ['affectedUrl', 'notContains', '%', ['R1', 'R2', 'R3', 'R5', 'R6']],
      // tool: R1 nuclei, R2 NULL, R3 NULL, R4 httpx, R5 nuclei, R6 nuclei
      ['tool', 'exists', undefined, ['R1', 'R4', 'R5', 'R6']],
      ['tool', 'missing', undefined, ['R2', 'R3']],
      ['tool', 'eq', 'nuclei', ['R1', 'R5', 'R6']],
      ['tool', 'neq', 'nuclei', ['R2', 'R3', 'R4']],
      ['tool', 'in', ['httpx'], ['R4']],
      ['tool', 'notIn', ['nuclei', 'httpx'], ['R2', 'R3']],
      // severity: R1 high, R2 low, R3 medium, R4 critical, R5 info, R6 high
      ['severity', 'eq', 'high', ['R1', 'R6']],
      ['severity', 'neq', 'high', ['R2', 'R3', 'R4', 'R5']],
      ['severity', 'in', ['low', 'info'], ['R2', 'R5']],
      ['severity', 'notIn', ['high', 'critical'], ['R2', 'R3', 'R5']],
      // cvssScore: R1 9.8, R4 5, R6 7, others NULL
      ['cvssScore', 'gte', '7', ['R1', 'R6']],
      ['cvssScore', 'gt', '7', ['R1']],
      ['cvssScore', 'lt', '7', ['R4']],
      ['cvssScore', 'lte', '5', ['R4']],
      ['cvssScore', 'eq', '5', ['R4']],
      ['cvssScore', 'neq', '9.8', ['R2', 'R3', 'R4', 'R5', 'R6']],
      // epssScore: R1 0.5, R4 0.01, others NULL
      ['epssScore', 'gt', '0.1', ['R1']],
      ['epssScore', 'neq', '0.5', ['R2', 'R3', 'R4', 'R5', 'R6']],
      // discoveredBy: R1 tool, R2 manual, R3 ai_tool, R4 tool, R5 manual, R6 tool
      ['discoveredBy', 'eq', 'manual', ['R2', 'R5']],
      ['discoveredBy', 'neq', 'tool', ['R2', 'R3', 'R5']],
      ['discoveredBy', 'in', ['ai_tool'], ['R3']],
      ['discoveredBy', 'notIn', ['tool', 'manual'], ['R3']],
      ['discoveredBy', 'eq', 'ai', []],
      // name and host
      ['name', 'eq', 'R1', ['R1']],
      ['name', 'neq', 'R1', ['R2', 'R3', 'R4', 'R5', 'R6']],
      ['name', 'notIn', ['R1', 'R2'], ['R3', 'R4', 'R5', 'R6']],
      ['name', 'contains', 'r', APPROVED],
      ['name', 'contains', '_', []],
      ['host', 'neq', 'nope.example.com', APPROVED],
      // overdue: open AND dueAt < now() (R1, R6); R4 fixed and R5 dismissed are past due but not open
      ['overdue', 'eq', 'true', ['R1', 'R6']],
      ['overdue', 'eq', 'false', ['R2', 'R3', 'R4', 'R5']],
    ];

    it.each(cases.map((c) => [`${c[0]} ${c[1]} ${JSON.stringify(c[2] ?? null)}`, c] as const))(
      '%s',
      async (_title, [field, op, value, expected]) => {
        expect(await names(and(cond(field, op, value)), { status: 'all' })).toEqual(expected);
      },
    );

    it('target eq / neq / in', async () => {
      expect(await names(and(cond('target', 'eq', targetA)), { status: 'all' })).toEqual(APPROVED);
      expect(await names(and(cond('target', 'neq', targetA)), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('target', 'in', [targetB])), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('host', 'eq', hostA)), { status: 'all' })).toEqual(APPROVED);
    });

    it('overdue eq false with the default (open) status', async () => {
      expect(await names(and(cond('overdue', 'eq', 'false')))).toEqual(['R2', 'R3']);
      expect(await names(and(cond('overdue', 'eq', 'true')))).toEqual(['R1', 'R6']);
    });
  });

  describe('created (firstDetectedDate)', () => {
    // R1 03-10T12:00:00Z, R2 NULL, R3 03-11T00:00Z, R4 03-09T23:59:59.999Z, R5 01-01T00:00Z, R6 03-10T12:00:00.001Z
    const cases: Case[] = [
      ['created', 'gte', '2026-03-10T12:00:00Z', ['R1', 'R3', 'R6']],
      ['created', 'gt', '2026-03-10T12:00:00Z', ['R3', 'R6']],
      ['created', 'lte', '2026-03-10T12:00:00Z', ['R1', 'R4', 'R5']],
      ['created', 'lt', '2026-03-10T12:00:00Z', ['R4', 'R5']],
      ['created', 'gte', '2026-03-10T12:00:00.001Z', ['R3', 'R6']],
      ['created', 'gt', '2026-03-10T12:00:00.001Z', ['R3']],
      ['created', 'gt', '2026-03-10T12:00:00.000999Z', ['R3', 'R6']],
      ['created', 'lte', '2026-03-09T23:59:59.999Z', ['R4', 'R5']],
      ['created', 'lt', '2026-03-09T23:59:59.999Z', ['R5']],
      // Same instant as 12:00Z, written with offsets.
      ['created', 'gte', '2026-03-10T19:00:00+07:00', ['R1', 'R3', 'R6']],
      ['created', 'gt', '2026-03-10T19:00:00+07:00', ['R3', 'R6']],
      ['created', 'lt', '2026-03-10T07:00:00-05:00', ['R4', 'R5']],
      ['created', 'lte', '2026-03-10T17:45:00+05:45', ['R1', 'R4', 'R5']],
      ['created', 'gte', '2026-03-10T12:00:00+00:00', ['R1', 'R3', 'R6']],
      ['created', 'gte', '2026-03-11T14:00:00+14:00', ['R3']],
      ['created', 'lt', '2026-03-10T00:00:00-12:00', ['R4', 'R5']],
      // NULL (R2) never matches a bound; extreme years are valid bounds.
      ['created', 'gte', '0001-01-01T00:00:00Z', ['R1', 'R3', 'R4', 'R5', 'R6']],
      ['created', 'lt', '9999-12-31T23:59:59Z', ['R1', 'R3', 'R4', 'R5', 'R6']],
      ['created', 'lt', '2025-01-01', []],
    ];

    it.each(cases.map((c) => [`${c[1]} ${String(c[2])}`, c] as const))('%s', async (_t, [field, op, value, expected]) => {
      expect(await names(and(cond(field, op, value)), { status: 'all' })).toEqual(expected);
    });

    it('a date-only range gte/lt (bounds a day away from every row in any session zone)', async () => {
      const filter = and(cond('created', 'gte', '2026-03-01'), cond('created', 'lt', '2026-03-12'));
      expect(await names(filter, { status: 'all' })).toEqual(['R1', 'R3', 'R4', 'R6']);
    });

    it('reads a datetime without a zone in the session time zone', async () => {
      const result = await names(and(cond('created', 'gte', '2026-03-10T12:00:00')), { status: 'all' });
      if (sessionTimeZone === 'UTC' || sessionTimeZone === 'Etc/UTC') {
        expect(result).toEqual(['R1', 'R3', 'R6']);
      }
    });
  });

  describe('status field versus the legacy status param', () => {
    const cases: Array<[string, unknown, Record<string, string>, string[]]> = [
      ['no status anywhere: open by default', undefined, {}, OPEN],
      ['legacy status=all', undefined, { status: 'all' }, APPROVED],
      ['legacy status=fixed', undefined, { status: 'fixed' }, ['R4']],
      ['legacy status=dismissed', undefined, { status: 'dismissed' }, ['R5']],
      ['legacy status=pending_review', undefined, { status: 'pending_review' }, ['R7']],
      ['legacy status=rejected', undefined, { status: 'rejected' }, ['R8']],
      ['status eq open', and(cond('status', 'eq', 'open')), {}, OPEN],
      ['status eq new', and(cond('status', 'eq', 'new')), {}, ['R2', 'R6']],
      ['status eq active', and(cond('status', 'eq', 'active')), {}, ['R1']],
      ['status eq resurfaced', and(cond('status', 'eq', 'resurfaced')), {}, ['R3']],
      ['status eq fixed', and(cond('status', 'eq', 'fixed')), {}, ['R4']],
      ['status eq dismissed (expired dismissal is not)', and(cond('status', 'eq', 'dismissed')), {}, ['R5']],
      ['status in [fixed, dismissed]', and(cond('status', 'in', ['fixed', 'dismissed'])), {}, ['R4', 'R5']],
      ['status neq open (approved base, no proposals)', and(cond('status', 'neq', 'open')), {}, ['R4', 'R5']],
      ['status notIn [open, fixed]', and(cond('status', 'notIn', ['open', 'fixed'])), {}, ['R5']],
      ['status neq dismissed', and(cond('status', 'neq', 'dismissed')), {}, ['R1', 'R2', 'R3', 'R4', 'R6']],
      ['status eq pending_review', and(cond('status', 'eq', 'pending_review')), {}, ['R7']],
      ['status eq rejected', and(cond('status', 'eq', 'rejected')), {}, ['R8']],
      ['status in [pending_review, rejected]', and(cond('status', 'in', ['pending_review', 'rejected'])), {}, ['R7', 'R8']],
      ['status in [open, pending_review]', and(cond('status', 'in', ['open', 'pending_review'])), {}, [...OPEN, 'R7'].sort()],
      ['status neq pending_review never surfaces rejected', and(cond('status', 'neq', 'pending_review')), {}, APPROVED],
      ['status notIn [pending_review, rejected]', and(cond('status', 'notIn', ['pending_review', 'rejected'])), {}, APPROVED],
      ['tree status replaces legacy status=fixed', and(cond('status', 'eq', 'open')), { status: 'fixed' }, OPEN],
      ['tree status replaces legacy status=pending_review', and(cond('status', 'eq', 'fixed')), { status: 'pending_review' }, ['R4']],
      ['legacy status applies when the tree has no status', and(cond('severity', 'eq', 'critical')), { status: 'fixed' }, ['R4']],
      ['legacy default open ANDs a tree without status', and(cond('severity', 'eq', 'critical')), {}, []],
      ['proposal + another condition', and(cond('status', 'eq', 'pending_review'), cond('severity', 'eq', 'high')), {}, ['R7']],
      ['discoveredBy ai only via a review status', and(cond('status', 'in', ['pending_review', 'rejected']), cond('discoveredBy', 'eq', 'ai')), {}, ['R7', 'R8']],
      ['status inside an OR group keeps the approved base', and({ logic: 'or', conditions: [cond('status', 'eq', 'fixed'), cond('severity', 'eq', 'high')] }), {}, ['R1', 'R4', 'R6']],
      // The approved base is lifted only for an AND root with a top-level positive review
      // status. Anywhere else the proposals (R7 pending_review, R8 rejected, both high) stay
      // unreachable, so they cannot leak through another branch.
      ['OR root with pending_review keeps the base: no proposal leaks through the severity branch', or(cond('status', 'eq', 'pending_review'), cond('severity', 'eq', 'high')), {}, ['R1', 'R6']],
      ['OR root with rejected in a list keeps the base', or(cond('status', 'in', ['rejected', 'pending_review']), cond('severity', 'eq', 'high')), {}, ['R1', 'R6']],
      ['OR root with only a review status finds nothing', or(cond('status', 'eq', 'pending_review')), {}, []],
      ['OR root: neq pending_review OR severity high never surfaces proposals', or(cond('status', 'neq', 'pending_review'), cond('severity', 'eq', 'high')), {}, APPROVED],
      ['review status inside an OR group keeps the base', and({ logic: 'or', conditions: [cond('status', 'eq', 'pending_review'), cond('severity', 'eq', 'high')] }), {}, ['R1', 'R6']],
      ['review status inside an AND group keeps the base (unreachable)', and({ logic: 'and', conditions: [cond('status', 'eq', 'rejected'), cond('severity', 'eq', 'high')] }), {}, []],
      ['top-level review status with a sibling OR group still lifts the base for the AND root', and(cond('status', 'eq', 'pending_review'), { logic: 'or', conditions: [cond('severity', 'eq', 'high'), cond('tag', 'eq', 'xss')] }), {}, ['R7']],
    ];

    it.each(cases)('%s', async (_t, filter, extra, expected) => {
      expect(await names(filter, extra)).toEqual(expected);
    });
  });

  describe('combined groups', () => {
    it.each([
      [
        'severity in [high, critical] AND (tag eq xss OR cve contains 2024)',
        and(cond('severity', 'in', ['high', 'critical']), {
          logic: 'or',
          conditions: [cond('tag', 'eq', 'xss'), cond('cve', 'contains', '2024')],
        }),
        ['R1', 'R4', 'R6'],
      ],
      [
        'port exists AND (ip missing OR tag eq xss)',
        and(cond('port', 'exists'), { logic: 'or', conditions: [cond('ip', 'missing'), cond('tag', 'eq', 'xss')] }),
        ['R4', 'R6'],
      ],
      ['tag missing OR cve missing', or(cond('tag', 'missing'), cond('cve', 'missing')), ['R2', 'R3', 'R5']],
      [
        '(high AND port 443) OR (tool missing AND created >= 03-11)',
        or(
          { logic: 'and', conditions: [cond('severity', 'eq', 'high'), cond('port', 'eq', '443')] },
          { logic: 'and', conditions: [cond('tool', 'missing'), cond('created', 'gte', '2026-03-11T00:00:00Z')] },
        ),
        ['R1', 'R3', 'R6'],
      ],
      [
        'every presence op negated stays NULL-safe',
        and(cond('tag', 'missing'), cond('cve', 'missing'), cond('port', 'missing'), cond('ip', 'missing'), cond('affectedUrl', 'missing'), cond('tool', 'missing'), cond('cwe', 'missing')),
        ['R2', 'R3'],
      ],
    ])('%s', async (_t, filter, expected) => {
      expect(await names(filter, { status: 'all' })).toEqual(expected);
    });

    it('status eq open AND overdue eq false AND tag missing', async () => {
      expect(
        await names(and(cond('status', 'eq', 'open'), cond('overdue', 'eq', 'false'), cond('tag', 'missing'))),
      ).toEqual(['R2', 'R3']);
    });

    it('accepts the bracket (qs) form of the tree', async () => {
      const res = await request(server)
        .get('/api/vulnerabilities')
        .query('status=all&filter[logic]=and&filter[items][0][field]=tag&filter[items][0][op]=missing')
        .set(headers)
        .expect(200);
      expect((res.body as { data: { name: string }[] }).data.map((v) => v.name).sort()).toEqual(['R2', 'R3']);
    });
  });

  describe('q (name search) matches LIKE metacharacters literally', () => {
    it.each([
      ['%', ['promo 100% off']],
      ['0%', ['promo 100% off']],
      ['_', ['snake a_b']],
      ['a_b', ['snake a_b']],
      ['\\', ['path C:\\dir']],
      ['C:\\d', ['path C:\\dir']],
      ["O'Brien", ["O'Brien"]],
      ["'; DROP TABLE vulnerabilities;--", [DROP]],
      ["%' OR 1=1 --", []],
      ["' OR '1'='1", []],
      ['promo', ['promo 100% off', 'promo 1000 off']],
    ])('q=%j', async (q, expected) => {
      expect(await names(undefined, { q }, searchHeaders)).toEqual(expected);
    });

    it('name contains matches the same rows as q', async () => {
      expect(await names(and(cond('name', 'contains', '%')), {}, searchHeaders)).toEqual(['promo 100% off']);
      expect(await names(and(cond('name', 'contains', '_')), {}, searchHeaders)).toEqual(['snake a_b']);
      expect(await names(and(cond('name', 'contains', '\\')), {}, searchHeaders)).toEqual(['path C:\\dir']);
      expect(await names(and(cond('name', 'notContains', '%')), { q: 'promo' }, searchHeaders)).toEqual(['promo 1000 off']);
    });
  });

  describe('SQL-looking values are plain data', () => {
    const payloads = [
      "'; DROP TABLE vulnerabilities;--",
      "%' OR 1=1 --",
      "' OR '1'='1",
      '") OR 1=1 --',
      '1); SELECT pg_sleep(5); --',
      '$1',
      ':workspaceId',
    ];

    it.each(payloads)('%j', async (payload) => {
      expect(await names(and(cond('name', 'eq', payload)), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('name', 'contains', payload)), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('name', 'neq', payload)), { status: 'all' })).toEqual(APPROVED);
      expect(await names(and(cond('tag', 'in', [payload, 'x'])), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('tag', 'notIn', [payload])), { status: 'all' })).toEqual(APPROVED);
      expect(await names(and(cond('cve', 'contains', payload)), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('affectedUrl', 'notContains', payload)), { status: 'all' })).toEqual(APPROVED);
      expect(await names(and(cond('tool', 'eq', payload)), { status: 'all' })).toEqual([]);
      expect(await names(and(cond('host', 'contains', payload)), { status: 'all' })).toEqual([]);
      expect(await names(undefined, { q: payload, status: 'all' })).toEqual([]);
    });

    it('exact-matches a stored name that looks like SQL', async () => {
      expect(await names(and(cond('name', 'eq', DROP)), {}, searchHeaders)).toEqual([DROP]);
      const [{ n }]: { n: number }[] = await dataSource.query(`SELECT count(*)::int AS n FROM vulnerabilities`);
      expect(n).toBeGreaterThan(0);
    });
  });

  describe('sorting and pagination with a filter', () => {
    const tagExists = and(cond('tag', 'exists'));

    it('pages a filtered list sorted by name', async () => {
      const page = async (p: number) => {
        const res = await get({ status: 'all', filter: JSON.stringify(tagExists), sortBy: 'name', sortOrder: 'ASC', limit: 2, page: p }).expect(200);
        const body = res.body as { data: { name: string }[]; total: number };
        return { names: body.data.map((v) => v.name), total: body.total };
      };
      expect(await page(1)).toEqual({ names: ['R1', 'R4'], total: 4 });
      expect(await page(2)).toEqual({ names: ['R5', 'R6'], total: 4 });
      expect(await page(3)).toEqual({ names: [], total: 4 });
    });

    it('sorts a nullable column NULLS LAST under a filter', async () => {
      const filter = JSON.stringify(or(cond('tag', 'missing'), cond('cve', 'missing')));
      const order = async (sortOrder: string) =>
        ((await get({ status: 'all', filter, sortBy: 'firstDetectedDate', sortOrder }).expect(200)).body as {
          data: { name: string }[];
        }).data.map((v) => v.name);
      expect(await order('ASC')).toEqual(['R5', 'R3', 'R2']);
      expect(await order('DESC')).toEqual(['R3', 'R5', 'R2']);
    });

    it('keeps the default severity order under a filter', async () => {
      const res = await get({ status: 'all', filter: JSON.stringify(tagExists) }).expect(200);
      const order = (res.body as { data: { name: string }[] }).data.map((v) => v.name);
      expect(order[0]).toBe('R4');
      expect(order[order.length - 1]).toBe('R5');
      expect([...order].sort()).toEqual(['R1', 'R4', 'R5', 'R6']);
    });
  });

  describe('workspace isolation', () => {
    it('never returns another workspace\'s rows through any filter', async () => {
      const everything = or(
        cond('tag', 'exists'), cond('tag', 'missing'), cond('cve', 'missing'), cond('tool', 'missing'),
        cond('ip', 'exists'), cond('ip', 'missing'), cond('name', 'notContains', 'zzz'),
        cond('created', 'gte', '0001-01-01T00:00:00Z'), cond('overdue', 'eq', 'false'),
      );
      expect(await names(everything, { status: 'all' }, otherHeaders)).toEqual(['B1', 'B2']);
      expect(await names(and(cond('status', 'in', ['pending_review', 'rejected'])), {}, otherHeaders)).toEqual([]);
      expect(await names(and(cond('target', 'eq', targetA)), { status: 'all' }, otherHeaders)).toEqual([]);
      expect(await names(and(cond('host', 'eq', hostA)), { status: 'all' }, otherHeaders)).toEqual([]);
      expect(await names(and(cond('target', 'eq', targetB)), { status: 'all' })).toEqual([]);
      expect(await names(everything, { status: 'all' })).toEqual(APPROVED);
      expect(await names(undefined, { q: 'R' }, otherHeaders)).toEqual([]);
      expect(await names(undefined, { q: 'promo' })).toEqual([]);
    });

    it('a legacy targetId of another workspace yields nothing', async () => {
      expect(await names(undefined, { status: 'all', targetId: targetA }, otherHeaders)).toEqual([]);
    });
  });

  describe('invalid input is a 400, never a 500', () => {
    const bad = (label: string, filter: unknown): [string, string] => [
      label,
      typeof filter === 'string' ? filter : JSON.stringify(filter),
    ];
    const many = (n: number) => Array.from({ length: n }, () => cond('tag', 'exists'));

    it.each([
      bad('malformed JSON', '{bad'),
      bad('JSON array root', '[]'),
      bad('JSON string root', '"x"'),
      bad('JSON number root', '1'),
      bad('unknown logic', { logic: 'xor', items: [] }),
      bad('items not an array', { logic: 'and', items: {} }),
      bad('unknown field', and(cond('nope', 'eq', 'a'))),
      bad('field __proto__', and(cond('__proto__', 'eq', 'a'))),
      bad('field constructor', and(cond('constructor', 'eq', 'a'))),
      bad('field toString', and(cond('toString', 'exists'))),
      bad('field hasOwnProperty', and(cond('hasOwnProperty', 'eq', 'a'))),
      bad('op __proto__', and(cond('tag', '__proto__', 'a'))),
      bad('op constructor', and(cond('tag', 'constructor', 'a'))),
      bad('created not a date', and(cond('created', 'gte', 'yesterday'))),
      bad('created Feb 30', and(cond('created', 'gte', '2026-02-30'))),
      bad('created month 13', and(cond('created', 'gte', '2026-13-01'))),
      bad('created hour 25', and(cond('created', 'gte', '2026-03-10T25:00:00Z'))),
      bad('created hour 24', and(cond('created', 'gte', '2026-03-10T24:00:00Z'))),
      bad('created offset +15:00', and(cond('created', 'gte', '2026-03-10T10:00:00+15:00'))),
      bad('created space separator', and(cond('created', 'gte', '2026-03-10 10:00:00'))),
      bad('created year 0', and(cond('created', 'gte', '0000-01-01'))),
      bad('created unpadded', and(cond('created', 'gte', '2026-3-1'))),
      bad('created SQL', and(cond('created', 'gte', "2026-01-01'; DROP TABLE vulnerabilities;--"))),
      bad('created empty', and(cond('created', 'gte', ''))),
      bad('created as list', and(cond('created', 'gte', ['2026-01-01']))),
      bad('created eq (not allowed)', and(cond('created', 'eq', '2026-01-01'))),
      bad('created exists (not allowed)', and(cond('created', 'exists'))),
      bad('severity bad enum', and(cond('severity', 'eq', 'urgent'))),
      bad('status all (legacy only)', and(cond('status', 'eq', 'all'))),
      bad('status upper case', and(cond('status', 'eq', 'OPEN'))),
      bad('status contains', and(cond('status', 'contains', 'open'))),
      bad('status exists', and(cond('status', 'exists'))),
      bad('discoveredBy bad enum', and(cond('discoveredBy', 'eq', 'robot'))),
      bad('overdue not a boolean', and(cond('overdue', 'eq', 'yes'))),
      bad('overdue neq', and(cond('overdue', 'neq', 'true'))),
      bad('target not a uuid', and(cond('target', 'eq', 'not-a-uuid'))),
      bad('port out of range', and(cond('port', 'eq', '65536'))),
      bad('port negative', and(cond('port', 'eq', '-1'))),
      bad('ip invalid', and(cond('ip', 'eq', '999.1.1.1'))),
      bad('cvssScore exponent', and(cond('cvssScore', 'gt', '1e3'))),
      bad('cvssScore negative', and(cond('cvssScore', 'gt', '-1'))),
      bad('cvssScore NaN', and(cond('cvssScore', 'gt', 'NaN'))),
      bad('exists with a value', and(cond('tag', 'exists', 'x'))),
      bad('missing with a list', and(cond('tag', 'missing', ['a']))),
      bad('missing with an empty list', and(cond('tag', 'missing', []))),
      bad('exists with null', and({ field: 'tag', op: 'exists', value: null })),
      bad('exists on severity (not allowed)', and(cond('severity', 'exists'))),
      bad('missing on name (not allowed)', and(cond('name', 'missing'))),
      bad('missing on cvssScore (not allowed)', and(cond('cvssScore', 'missing'))),
      bad('in with a string', and(cond('tag', 'in', 'x'))),
      bad('eq with a list', and(cond('tag', 'eq', ['x']))),
      bad('in with an empty list', and(cond('tag', 'in', []))),
      bad('in with 51 values', and(cond('tag', 'in', Array.from({ length: 51 }, (_, i) => `t${i}`)))),
      bad('value of 256 characters', and(cond('name', 'contains', 'a'.repeat(256)))),
      bad('value with NUL', and(cond('name', 'contains', 'a\u0000b'))),
      bad('value as an object', and({ field: 'name', op: 'eq', value: { a: 1 } })),
      bad('21 root conditions', and(...many(21))),
      bad('a group of 21 conditions', and({ logic: 'and', conditions: many(21) })),
      bad('two groups totalling 22', and({ logic: 'or', conditions: many(11) }, { logic: 'or', conditions: many(11) })),
      bad('nested group', and({ logic: 'or', conditions: [{ logic: 'and', conditions: [cond('tag', 'exists')] }] })),
      bad('empty group', and({ logic: 'or', conditions: [] })),
    ])('%s', async (_label, raw) => {
      await request(server).get('/api/vulnerabilities').query({ filter: raw }).set(headers).expect(400);
    });

    it('accepts exactly 20 conditions', async () => {
      expect(await names(and(...many(20)), { status: 'all' })).toEqual(['R1', 'R4', 'R5', 'R6']);
    });

    it('rejects a repeated filter param', async () => {
      await request(server)
        .get('/api/vulnerabilities')
        .query(`filter=${encodeURIComponent(JSON.stringify(and(cond('tag', 'exists'))))}&filter=x`)
        .set(headers)
        .expect(400);
    });

    it('rejects a bad legacy status and a value object via qs brackets', async () => {
      await get({ status: 'bogus' }).expect(400);
      await request(server)
        .get('/api/vulnerabilities')
        .query('filter[logic]=and&filter[items][0][field]=tag&filter[items][0][op]=eq&filter[items][0][value][a]=1')
        .set(headers)
        .expect(400);
    });

    it('treats __proto__ keys as inert data', async () => {
      const raw =
        '{"logic":"and","__proto__":{"polluted":"yes"},"items":[{"field":"tag","op":"exists","__proto__":{"polluted":"yes"}}]}';
      const res = await request(server).get('/api/vulnerabilities').query({ status: 'all', filter: raw }).set(headers);
      expect([200, 400]).toContain(res.status);
      if (res.status === 200) {
        expect((res.body as { data: { name: string }[] }).data.map((v) => v.name).sort()).toEqual(['R1', 'R4', 'R5', 'R6']);
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      const qs = await request(server)
        .get('/api/vulnerabilities')
        .query('filter[__proto__][logic]=and&__proto__[polluted]=yes&constructor[prototype][polluted]=yes')
        .set(headers);
      expect(qs.status).toBeLessThan(500);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('rejects an injected sortBy together with a filter', async () => {
      await get({ filter: JSON.stringify(and(cond('tag', 'exists'))), sortBy: 'name;DROP TABLE vulnerabilities' }).expect(400);
    });
  });
  describe('hardening', () => {
    it.each([
      ['q with a NUL byte', 'q=%00'],
      ['q over 255 characters', `q=${'a'.repeat(256)}`],
      ['a tag with a NUL byte', 'tags=a%00b'],
      ['a tag over 255 characters', `tags=${'a'.repeat(256)}`],
      ['more than 50 tags', Array.from({ length: 51 }, (_, i) => `tags=t${i}`).join('&')],
      ['search with a NUL byte', 'search=%00'],
      ['an unknown sortBy column', 'sortBy=nope'],
      ['a real column that is not sortable', 'sortBy=description'],
      ['a different-case sortBy', 'sortBy=SEVERITY'],
      ['createdFrom as a week date (an Invalid Date bound)', 'createdFrom=2026-W01-1'],
      ['createdFrom as an ordinal date', 'createdFrom=2026-031'],
      ['createdTo Feb 30', 'createdTo=2026-02-30'],
      ['createdFrom as free text', 'createdFrom=yesterday'],
    ])('rejects %s with 400, not a database 500', async (_name, qs) => {
      await request(server).get(`/api/vulnerabilities?${qs}`).set(headers).expect(400);
    });

    it('still serves ordinary q and tags', async () => {
      await get({ status: 'all', q: 'R1', tags: ['xss'] }).expect(200);
    });

    it.each(['severity', 'name', 'createdAt', 'updatedAt', 'detectionStatus', 'timesDetected', 'firstDetectedDate', 'lastSeenDate', 'fixedAt', 'dueAt', 'cvssScore', 'epssScore'])(
      'orders by %s without a database error',
      async (sortBy) => {
        await get({ status: 'all', sortBy, sortOrder: 'ASC' }).expect(200);
        await get({ status: 'all', sortBy, sortOrder: 'DESC' }).expect(200);
      },
    );

    it('rejects more than 6 expensive conditions, accepts 6', async () => {
      const heavy = (n: number) => and(...Array.from({ length: n }, () => cond('status', 'in', ['new', 'active'])));
      await get({ filter: JSON.stringify(heavy(6)) }).expect(200);
      const res = await get({ filter: JSON.stringify(heavy(7)) }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/expensive/);
    });

    it.each([
      ['page=1e300', 'page=1e300'],
      ['page=1.5', 'page=1.5'],
      ['page=abc', 'page=abc'],
      ['page=0', 'page=0'],
      ['page=10001', 'page=10001'],
      ['page=99999999999999999999', 'page=99999999999999999999'],
      ['limit=1e3x', 'limit=1e3x'],
      ['limit=1e300', 'limit=1e300'],
      ['limit=2.5', 'limit=2.5'],
      ['limit=101', 'limit=101'],
      ['a repeated page', 'page=1&page=2'],
    ])('rejects %s with 400, never a 500 (list and activity)', async (_name, qs) => {
      await request(server).get(`/api/vulnerabilities?${qs}`).set(headers).expect(400);
      await request(server).get(`/api/vulnerabilities/activity?${qs}`).set(headers).expect(400);
    });

    it('still serves the largest page and limit', async () => {
      await request(server).get('/api/vulnerabilities?page=10000&limit=100&status=all').set(headers).expect(200);
      await request(server).get('/api/vulnerabilities/activity?page=10000&limit=100').set(headers).expect(200);
    });

    describe('text hygiene', () => {
      const BIDI = '\u202E';
      it.each([
        ['q with a bidi override', `q=a${encodeURIComponent(BIDI)}b`],
        ['q with a line separator', `q=a${encodeURIComponent('\u2028')}b`],
        ['q with a newline', 'q=a%0Ab'],
        ['a tag with a bidi isolate', `tags=a${encodeURIComponent('\u2067')}b`],
        ['search with a paragraph separator', `search=a${encodeURIComponent('\u2029')}b`],
      ])('rejects %s', async (_name, qs) => {
        await request(server).get(`/api/vulnerabilities?${qs}`).set(headers).expect(400);
      });

      it.each([
        ['a bidi override', BIDI],
        ['a line separator', '\u2028'],
        ['a lone surrogate', '\uD800'],
        ['a newline', '\n'],
        ['a C1 control', '\u0085'],
      ])('rejects %s in a filter value', async (_name, ch) => {
        await get({ filter: JSON.stringify(and(cond('name', 'contains', `a${ch}b`))), status: 'all' }).expect(400);
        await get({ filter: JSON.stringify(and(cond('tag', 'in', ['ok', `a${ch}b`]))), status: 'all' }).expect(400);
      });

      it.each([
        ['an emoji ZWJ sequence', '👩\u200D👩\u200D👧\u200D👦'],
        ['Vietnamese', 'Lỗ hổng đăng nhập'],
        ['CJK', '日本語 中文'],
        ['a tab', 'a\tb'],
      ])('accepts %s in q and in a filter value', async (_name, text) => {
        await get({ q: text, status: 'all' }).expect(200);
        await get({ filter: JSON.stringify(and(cond('name', 'contains', text))), status: 'all' }).expect(200);
      });
    });

    describe('legacy params count against the filter caps', () => {
      const heavyStatus = (n: number) => and(...Array.from({ length: n }, () => cond('status', 'in', ['new', 'active'])));

      it('rejects 6 expensive tree conditions + q + overdue=true, accepts the same 6 alone', async () => {
        await get({ filter: JSON.stringify(heavyStatus(6)) }).expect(200);
        const res = await get({ filter: JSON.stringify(heavyStatus(6)), q: 'R', overdue: 'true' }).expect(400);
        expect(JSON.stringify(res.body)).toMatch(/expensive/);
      });

      it('counts q and overdue one each', async () => {
        await get({ filter: JSON.stringify(heavyStatus(4)), q: 'R', overdue: 'true' }).expect(200);
        await get({ filter: JSON.stringify(heavyStatus(5)), q: 'R', overdue: 'true' }).expect(400);
        await get({ filter: JSON.stringify(heavyStatus(5)), q: 'R' }).expect(200);
        await get({ filter: JSON.stringify(heavyStatus(6)), q: 'R' }).expect(400);
      });

      it('counts the legacy status when the tree has no status condition, but not when it has one', async () => {
        const likes = and(...Array.from({ length: 6 }, () => cond('name', 'contains', 'R')));
        await get({ filter: JSON.stringify(likes), status: 'all' }).expect(200);
        const res = await get({ filter: JSON.stringify(likes) }).expect(400); // default status=open is the 7th
        expect(JSON.stringify(res.body)).toMatch(/expensive/);
        await get({ filter: JSON.stringify(likes), status: 'fixed' }).expect(400);
        await get({ filter: JSON.stringify(heavyStatus(6)), status: 'open' }).expect(200); // legacy status replaced
      });

      it('counts tags, severity and targetIds toward the 20 conditions', async () => {
        const cheap = (n: number) => and(...Array.from({ length: n }, () => cond('tag', 'exists')));
        const legacy = { status: 'all', tags: ['sqli'], severity: ['high'], targetIds: [targetA] };
        await get({ ...legacy, filter: JSON.stringify(cheap(17)) }).expect(200);
        const res = await get({ ...legacy, filter: JSON.stringify(cheap(18)) }).expect(400);
        expect(JSON.stringify(res.body)).toMatch(/more than 20 conditions/);
      });

      it('weighs a long status list in the tree: 3 statuses lists of 4 cost 6, a 4th one is rejected', async () => {
        const list = ['new', 'active', 'resurfaced', 'fixed'];
        const tree = (n: number) => and(...Array.from({ length: n }, () => cond('status', 'in', list)));
        await get({ filter: JSON.stringify(tree(3)) }).expect(200);
        await get({ filter: JSON.stringify(tree(4)) }).expect(400);
      });
    });

    describe('statement timeout', () => {
      const previous = process.env.LIST_QUERY_TIMEOUT_MS;
      afterEach(() => {
        if (previous === undefined) delete process.env.LIST_QUERY_TIMEOUT_MS;
        else process.env.LIST_QUERY_TIMEOUT_MS = previous;
      });

      it('cancels a list query that cannot finish, answers 400, and leaves the pooled connection untouched', async () => {
        // A table lock stands in for a pathological scan: the list query waits on it and only the timeout ends it.
        const blocker = dataSource.createQueryRunner();
        await blocker.startTransaction();
        try {
          await blocker.query('LOCK TABLE vulnerabilities IN ACCESS EXCLUSIVE MODE');
          process.env.LIST_QUERY_TIMEOUT_MS = '300';
          const started = Date.now();
          const res = await get({ status: 'all' }).expect(400);
          expect(Date.now() - started).toBeLessThan(5_000);
          expect(JSON.stringify(res.body)).toMatch(/too expensive/);
        } finally {
          await blocker.rollbackTransaction();
          await blocker.release();
        }

        delete process.env.LIST_QUERY_TIMEOUT_MS;
        await get({ status: 'all' }).expect(200);
        // SET LOCAL ended with its transaction: no pooled connection keeps the 300 ms budget.
        const [{ statement_timeout }] = (await dataSource.query('SHOW statement_timeout'));
        expect(statement_timeout).not.toBe('300ms');
      });
    });
  });
});
