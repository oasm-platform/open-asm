import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { compileAssetFilter, type NewRowsScope } from '../src/modules/assets/asset-filter';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * The asset filter tree's newer operators against real Postgres, through the
 * real HTTP pipeline: exists/missing on every nullable field, NULL-safe
 * neq/notIn/notContains, `created` on each tab's own column (service, host,
 * discovered URL), LIKE escaping of the `value` search, tenant isolation and
 * 400s for malformed input.
 *
 * Workspace A (timestamps are `timestamp without time zone`, holding UTC):
 *
 *   host a      asset 2026-01-15  service SA :443  2026-02-01T10:00  every relation set
 *   host b_x    asset 2026-02-20  service SB :80   2026-03-01T00:00  response 404, cert with NULL host
 *   host cxx    asset 2026-03-01  service SC :8080 2026-03-01T00:00.001  no response, untagged-by-project
 *   host idle   asset 2026-04-01  no services, a DNS IP located in DE
 *
 * SA's discovered URLs: `.../login?p=50%off` (2026-02-05) and `.../old_page`
 * (2025-12-01), so the URL tab's `created` is provably the URL's own age.
 */
describe('Asset filter tree: presence, created and NULL-safe negation (e2e)', () => {
  jest.setTimeout(120_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let headers: Record<string, string>;
  let otherHeaders: Record<string, string>;
  let workspaceIds: string[] = [];
  let userIds: string[] = [];

  const stamp = Date.now();
  const domain = `e2e-presence-${stamp}.example.com`;
  const domainB = `e2e-presence-b-${stamp}.example.com`;
  const hostA = `a.${domain}`;
  const hostB = `b_x.${domain}`;
  const hostC = `cxx.${domain}`;
  const hostIdle = `idle.${domain}`;
  const tlsA = `tls-a.${domain}`;
  const URL_NEW = 'https://a.test/login?p=50%off';
  const URL_OLD = 'https://a.test/old_page';

  const IP_A = '203.0.113.231'; // US
  const IP_C = '203.0.113.232'; // no geolocation row
  const IP_IDLE = '203.0.113.233'; // DE
  const IP_B = '203.0.113.235'; // US, workspace B
  const SEEDED_GEO = [IP_A, IP_C, IP_IDLE, IP_B];

  let svcA: string;
  let svcB: string;
  let svcC: string;
  let svcOther: string;
  let projectA: string;
  let projectB: string;

  const one = async (sql: string, params: unknown[]): Promise<string> => {
    const rows: { id: string }[] = await dataSource.query(sql, params);
    return rows[0].id;
  };

  const target = (value: string, workspaceId: string) =>
    one(`INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`, [value, workspaceId]);
  const asset = (targetId: string, value: string, createdAt: string) =>
    one(`INSERT INTO assets (value, "targetId", "isPrimary", "createdAt") VALUES ($1, $2, false, $3) RETURNING id`, [
      value, targetId, createdAt,
    ]);
  const service = (assetId: string, value: string, port: number, createdAt: string) =>
    one(`INSERT INTO asset_services (value, port, "assetId", "createdAt") VALUES ($1, $2, $3, $4) RETURNING id`, [
      value, port, assetId, createdAt,
    ]);
  const response = (serviceId: string, status: number) =>
    one(`INSERT INTO http_responses ("assetServiceId", failed, status_code) VALUES ($1, false, $2) RETURNING id`, [
      serviceId, status,
    ]);
  const statusCode = (responseId: string, serviceId: string, code: number) =>
    dataSource.query(
      `INSERT INTO http_status_codes ("httpResponseId", "assetServiceId", "statusCode", "isPrimary") VALUES ($1, $2, $3, true)`,
      [responseId, serviceId, code],
    );
  const cert = (responseId: string, serviceId: string, host: string | null) =>
    dataSource.query(`INSERT INTO tls_certificates ("httpResponseId", "assetServiceId", host) VALUES ($1, $2, $3)`, [
      responseId, serviceId, host,
    ]);
  const tag = (serviceId: string, value: string) =>
    dataSource.query(`INSERT INTO asset_services_tags (tag, "assetServiceId") VALUES ($1, $2)`, [value, serviceId]);
  const dnsIp = (assetId: string, ip: string) =>
    dataSource.query(`INSERT INTO ip_observations ("assetId", ip, source) VALUES ($1, $2, 'dns_a')`, [assetId, ip]);
  const geo = (ip: string, code: string) =>
    dataSource.query(
      `INSERT INTO ip_geolocations (ip, status, "countryCode", "countryName", source, "geoUpdatedAt", "nextRefreshAt")
       VALUES ($1, 'RESOLVED', $2, $3, 'e2e', now(), now() + interval '30 days')`,
      [ip, code, code],
    );
  const removeSeededGeo = () =>
    dataSource.query(`DELETE FROM ip_geolocations WHERE ip = ANY($1::inet[])`, [SEEDED_GEO]);

  const and = (...items: unknown[]) => ({ logic: 'and', items });
  const or = (...items: unknown[]) => ({ logic: 'or', items });
  const cond = (field: string, op: string, value?: string | string[]) =>
    value === undefined ? { field, op } : { field, op, value };

  /** Rows of a tab; fails with the response body on a non-200. */
  const rows = async <T>(
    path: string,
    filter?: unknown,
    extra: Record<string, unknown> = {},
    hdrs = headers,
  ): Promise<{ data: T[]; total: number }> => {
    const res = await request(server)
      .get(path)
      .query({ limit: 100, ...extra, ...(filter === undefined ? {} : { filter: JSON.stringify(filter) }) })
      .set(hdrs);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
    const body = res.body as { data: T[]; total: number };
    return { data: body.data, total: Number(body.total) };
  };
  const pick = async <T>(path: string, key: keyof T, filter?: unknown, extra: Record<string, unknown> = {}, hdrs = headers) =>
    (await rows<T>(path, filter, extra, hdrs)).data.map((r) => String(r[key])).sort();

  const services = (filter?: unknown, extra: Record<string, unknown> = {}, hdrs = headers) =>
    pick<{ id: string }>('/api/assets', 'id', filter, extra, hdrs);
  const hosts = (filter?: unknown, extra: Record<string, unknown> = {}, hdrs = headers) =>
    pick<{ host: string }>('/api/assets/host', 'host', filter, extra, hdrs);
  const urls = (filter?: unknown, extra: Record<string, unknown> = {}) =>
    pick<{ url: string }>('/api/assets/url', 'url', filter, extra);
  const ports = (filter?: unknown, extra: Record<string, unknown> = {}) =>
    pick<{ port: string }>('/api/assets/port', 'port', filter, extra);
  const ips = (filter?: unknown, extra: Record<string, unknown> = {}) =>
    pick<{ ip: string }>('/api/assets/ip', 'ip', filter, extra);
  const tags = (filter?: unknown, extra: Record<string, unknown> = {}) =>
    pick<{ tag: string }>('/api/assets/tags', 'tag', filter, extra);
  const statusCodes = (filter?: unknown) => pick<{ statusCode: string }>('/api/assets/status-code', 'statusCode', filter);

  const svc = (labels: string) =>
    [...labels].map((l) => ({ A: svcA, B: svcB, C: svcC })[l] as string).sort();

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;

    const ctx = await createUserWithWorkspace(server, 'presence');
    const ctxB = await createUserWithWorkspace(server, 'presence-b');
    headers = ctx.headers;
    otherHeaders = ctxB.headers;
    workspaceIds = [ctx.workspace.id, ctxB.workspace.id];
    userIds = [ctx.user.userId, ctxB.user.userId];

    await removeSeededGeo();

    const targetId = await target(domain, ctx.workspace.id);
    const assetA = await asset(targetId, hostA, '2026-01-15 00:00:00');
    const assetB = await asset(targetId, hostB, '2026-02-20 00:00:00');
    const assetC = await asset(targetId, hostC, '2026-03-01 00:00:00');
    const assetIdle = await asset(targetId, hostIdle, '2026-04-01 00:00:00');

    svcA = await service(assetA, hostA, 443, '2026-02-01 10:00:00');
    svcB = await service(assetB, hostB, 80, '2026-03-01 00:00:00');
    svcC = await service(assetC, hostC, 8080, '2026-03-01 00:00:00.001');

    const respA = await response(svcA, 200);
    await statusCode(respA, svcA, 200);
    await dataSource.query(
      `INSERT INTO http_response_technologies ("httpResponseId", "assetServiceId", name, version) VALUES ($1, $2, 'Nginx', '1.25')`,
      [respA, svcA],
    );
    await cert(respA, svcA, tlsA);
    await dataSource.query(
      `INSERT INTO discovered_urls (url, "assetServiceId", "createdAt") VALUES ($1, $3, '2026-02-05 00:00:00'), ($2, $3, '2025-12-01 00:00:00')`,
      [URL_NEW, URL_OLD, svcA],
    );
    await tag(svcA, 'env%prod');
    await dnsIp(assetA, IP_A);
    await geo(IP_A, 'US');
    projectA = await one(`INSERT INTO projects (name, "workspaceId") VALUES ('e2e-presence', $1) RETURNING id`, [ctx.workspace.id]);
    await dataSource.query(`INSERT INTO project_assets ("projectId", "assetId") VALUES ($1, $2)`, [projectA, assetA]);

    const respB = await response(svcB, 404);
    await statusCode(respB, svcB, 404);
    await cert(respB, svcB, null);

    await tag(svcC, 'env_prod');
    await dnsIp(assetC, IP_C);

    await dnsIp(assetIdle, IP_IDLE);
    await geo(IP_IDLE, 'DE');

    // Workspace B: a fully related service that must never surface in A.
    const targetB = await target(domainB, ctxB.workspace.id);
    const assetOther = await asset(targetB, `only.${domainB}`, '2026-01-01 00:00:00');
    svcOther = await service(assetOther, `only.${domainB}`, 443, '2026-01-01 00:00:00');
    await tag(svcOther, 'env%prod');
    await dnsIp(assetOther, IP_B);
    await geo(IP_B, 'US');
    projectB = await one(`INSERT INTO projects (name, "workspaceId") VALUES ('e2e-presence-b', $1) RETURNING id`, [ctxB.workspace.id]);
    await dataSource.query(`INSERT INTO project_assets ("projectId", "assetId") VALUES ($1, $2)`, [projectB, assetOther]);
  });

  afterAll(async () => {
    if (dataSource) {
      await removeSeededGeo();
      await cleanupE2eData(dataSource, { workspaceIds, userIds });
    }
    await closeTestApp(app?.app);
  });

  describe('Services tab: exists / missing and NULL-safe negation', () => {
    const PROJECT = 'PROJECT';
    const cases: Array<[string, string, string | string[] | undefined, string]> = [
      ['tag', 'exists', undefined, 'AC'],
      ['tag', 'missing', undefined, 'B'],
      ['tag', 'missing', '', 'B'],
      ['tech', 'exists', undefined, 'A'],
      ['tech', 'missing', undefined, 'BC'],
      ['url', 'exists', undefined, 'A'],
      ['url', 'missing', undefined, 'BC'],
      ['title', 'exists', undefined, ''],
      ['title', 'missing', undefined, 'ABC'],
      ['tlsHost', 'exists', undefined, 'A'],
      ['tlsHost', 'missing', undefined, 'BC'],
      ['ip', 'exists', undefined, 'AC'],
      ['ip', 'missing', undefined, 'B'],
      ['project', 'exists', undefined, 'A'],
      ['project', 'missing', undefined, 'BC'],
      ['country', 'exists', undefined, 'A'],
      ['country', 'missing', undefined, 'BC'],
      // NULL-safe negation: rows without the relation are kept.
      ['tech', 'neq', 'Nginx', 'BC'],
      ['tech', 'notIn', ['Nginx', 'Nginx:1.25'], 'BC'],
      ['tlsHost', 'neq', tlsA, 'BC'],
      ['url', 'notIn', [URL_NEW], 'BC'],
      ['url', 'notContains', 'login', 'BC'],
      ['tag', 'neq', 'env%prod', 'BC'],
      ['tag', 'notIn', ['env%prod', 'env_prod'], 'B'],
      ['project', 'neq', PROJECT, 'BC'],
      ['project', 'notIn', [PROJECT], 'BC'],
      ['country', 'neq', 'US', 'BC'],
      ['country', 'notIn', ['US', 'DE'], 'BC'],
      ['ip', 'neq', IP_A, 'BC'],
      ['ip', 'notIn', [IP_A, IP_C], 'B'],
      ['statusCode', 'neq', '200', 'BC'],
      ['statusCode', 'notIn', ['404'], 'AC'],
      ['port', 'neq', '443', 'BC'],
      ['host', 'notContains', 'xx', 'AB'],
      // LIKE metacharacters in a contains value are literal.
      ['tag', 'contains', '%', 'A'],
      ['tag', 'contains', '_', 'C'],
      ['url', 'contains', '%', 'A'],
      ['url', 'contains', '_', 'A'],
      ['url', 'notContains', '%', 'BC'],
      ['host', 'contains', '_x', 'B'],
      ['tlsHost', 'contains', '_', ''],
      // created = the service's createdAt
      ['created', 'gte', '2026-03-01T00:00:00Z', 'BC'],
      ['created', 'gt', '2026-03-01T00:00:00Z', 'C'],
      ['created', 'lt', '2026-03-01T00:00:00Z', 'A'],
      ['created', 'lte', '2026-03-01T00:00:00Z', 'AB'],
      ['created', 'lte', '2026-03-01T00:00:00.001Z', 'ABC'],
      ['created', 'gte', '2026-03-01T07:00:00+07:00', 'BC'],
      ['created', 'lt', '2026-02-28T19:00:00-05:00', 'A'],
      ['created', 'gte', '2026-02-01T10:00:00Z', 'ABC'],
      ['created', 'gt', '2026-02-01T10:00:00Z', 'BC'],
      ['created', 'lt', '2026-01-01', ''],
    ];

    it.each(cases.map((c) => [`${c[0]} ${c[1]} ${JSON.stringify(c[2] ?? null)}`, c] as const))(
      '%s',
      async (_t, [field, op, value, expected]) => {
        const resolved = Array.isArray(value)
          ? value.map((v) => (v === PROJECT ? projectA : v))
          : value === PROJECT ? projectA : value;
        expect(await services(and(cond(field, op, resolved)))).toEqual(svc(expected));
      },
    );

    it('combines presence conditions in AND / OR groups', async () => {
      expect(await services(and(cond('ip', 'exists'), cond('tech', 'missing')))).toEqual(svc('C'));
      expect(await services(or(cond('tag', 'missing'), cond('project', 'exists')))).toEqual(svc('AB'));
      expect(
        await services(
          and(cond('created', 'gte', '2026-02-01T00:00:00Z'), {
            logic: 'or',
            conditions: [cond('country', 'exists'), cond('tlsHost', 'missing')],
          }),
        ),
      ).toEqual(svc('ABC'));
      expect(
        await services(and(cond('created', 'gte', '2026-03-01T00:00:00Z'), cond('created', 'lt', '2026-03-01T00:00:00.001Z'))),
      ).toEqual(svc('B'));
    });

    it('escapes LIKE metacharacters in the value search', async () => {
      expect(await services(undefined, { value: '_x' })).toEqual(svc('B'));
      expect(await services(undefined, { value: '%' })).toEqual([]);
      expect(await services(undefined, { value: '\\' })).toEqual([]);
      expect(await services(and(cond('tag', 'exists')), { value: 'xx' })).toEqual(svc('C'));
    });

    it('pages a filtered list', async () => {
      const filter = and(cond('created', 'gte', '2026-01-01T00:00:00Z'));
      const page1 = await rows<{ id: string }>('/api/assets', filter, { limit: 2, page: 1, sortBy: 'createdAt', sortOrder: 'ASC' });
      const page2 = await rows<{ id: string }>('/api/assets', filter, { limit: 2, page: 2, sortBy: 'createdAt', sortOrder: 'ASC' });
      expect(page1.total).toBe(3);
      expect(page2.total).toBe(3);
      expect([...page1.data, ...page2.data].map((r) => r.id)).toEqual([svcA, svcB, svcC]);
    });
  });

  describe('Hosts tab (host scope)', () => {
    it.each<[string, string, string | undefined, string[]]>([
      ['ip', 'exists', undefined, ['a', 'cxx', 'idle']],
      ['ip', 'missing', undefined, ['b_x']],
      ['country', 'exists', undefined, ['a', 'idle']],
      ['country', 'missing', undefined, ['b_x', 'cxx']],
      ['country', 'eq', 'DE', ['idle']],
      ['tag', 'exists', undefined, ['a', 'cxx']],
      ['tag', 'missing', undefined, ['b_x', 'idle']],
      ['tech', 'missing', undefined, ['b_x', 'cxx', 'idle']],
      ['url', 'missing', undefined, ['b_x', 'cxx', 'idle']],
      ['tlsHost', 'missing', undefined, ['b_x', 'cxx', 'idle']],
      ['project', 'exists', undefined, ['a']],
      ['project', 'missing', undefined, ['b_x', 'cxx', 'idle']],
      // A host without services has no port / tag, so the negations keep it.
      ['port', 'neq', '443', ['b_x', 'cxx', 'idle']],
      ['tag', 'neq', 'env%prod', ['b_x', 'cxx', 'idle']],
      ['tech', 'neq', 'Nginx', ['b_x', 'cxx', 'idle']],
      // created = the host's own createdAt, not its service's
      ['created', 'lt', '2026-02-01T00:00:00Z', ['a']],
      ['created', 'gte', '2026-02-20T00:00:00Z', ['b_x', 'cxx', 'idle']],
      ['created', 'gte', '2026-02-20T07:00:00+07:00', ['b_x', 'cxx', 'idle']],
      ['created', 'gt', '2026-03-01T00:00:00Z', ['idle']],
      ['created', 'lte', '2026-03-01T00:00:00Z', ['a', 'b_x', 'cxx']],
    ])('%s %s %j', async (field, op, value, expected) => {
      expect(await hosts(and(cond(field, op, value)))).toEqual(expected.map((h) => `${h}.${domain}`).sort());
    });

    it('combines hasServices with presence', async () => {
      expect(await hosts(and(cond('hasServices', 'eq', 'false'), cond('ip', 'exists')))).toEqual([hostIdle]);
    });

    it('escapes LIKE metacharacters in the value search', async () => {
      expect(await hosts(undefined, { value: '_x' })).toEqual([hostB]);
      expect(await hosts(undefined, { value: '%' })).toEqual([]);
      expect(await hosts(undefined, { value: '\\' })).toEqual([]);
    });
  });

  // The createdAt columns are `timestamp without time zone` holding UTC. The bound must be
  // compared as UTC wall-clock whatever the database session TimeZone is, so each case runs
  // the compiled filter in a transaction under several `SET LOCAL TIME ZONE` values.
  describe('created does not depend on the session TimeZone', () => {
    const ZONES = ['UTC', 'Asia/Ho_Chi_Minh', 'America/Los_Angeles', 'Pacific/Kiritimati'];

    /** Runs `SELECT <column> FROM <from> WHERE <scope> AND <compiled filter>` under a session zone. */
    const select = async (
      zone: string,
      scope: NewRowsScope,
      from: string,
      column: string,
      restrict: string,
      restrictParam: string,
      filter: ReturnType<typeof and>,
      naive = false,
    ): Promise<string[]> => {
      const compiled = compileAssetFilter(filter as never, 'tz', scope);
      if (!compiled) throw new Error('empty filter');
      const names = Object.keys(compiled.params);
      let sql = compiled.sql;
      names.forEach((n, i) => {
        sql = sql.replaceAll(`:${n}`, `$${i + 2}`);
      });
      if (naive) {
        // The pre-fix comparison: the bound cast to timestamptz, the column read in the session zone.
        sql = sql.replace(/CASE WHEN .* ELSE CAST\(\$2 AS timestamp\) END/, 'CAST($2 AS timestamptz)');
      }
      const runner = dataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL TIME ZONE '${zone}'`);
        const result: Array<Record<string, unknown>> = await runner.query(
          `SELECT ${column} AS v FROM ${from} WHERE ${restrict} = $1 AND ${sql}`,
          [restrictParam, ...names.map((n) => compiled.params[n])],
        );
        return result.map((r) => String(r.v)).sort();
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    };

    const hostRows = (zone: string, filter: ReturnType<typeof and>, naive = false) =>
      select(zone, 'asset', 'assets asset JOIN targets t ON t.id = asset."targetId"', 'asset.value', 't.value', domain, filter, naive);
    const serviceRows = (zone: string, filter: ReturnType<typeof and>) =>
      select(zone, 'service', 'asset_services asset_service JOIN assets a ON a.id = asset_service."assetId" JOIN targets t ON t.id = a."targetId"', 'asset_service.value', 't.value', domain, filter);
    const urlRows = (zone: string, filter: ReturnType<typeof and>) =>
      select(zone, 'url', 'discovered_urls du', 'du.url', 'du."assetServiceId"', svcA, filter);

    // asset createdAt: a 01-15, b_x 02-20, cxx 03-01, idle 04-01 (all 00:00:00 UTC)
    it.each<[string, string, string, string[]]>([
      ['zoned Z at the exact instant', 'gte', '2026-02-20T00:00:00Z', ['b_x', 'cxx', 'idle']],
      ['zoned Z just after', 'gt', '2026-02-20T00:00:00Z', ['cxx', 'idle']],
      ['offset +07:00 of the same instant', 'gte', '2026-02-20T07:00:00+07:00', ['b_x', 'cxx', 'idle']],
      ['offset -05:00 of the same instant', 'lt', '2026-02-19T19:00:00-05:00', ['a']],
      ['date only (read as UTC)', 'gte', '2026-02-20', ['b_x', 'cxx', 'idle']],
      ['date only, exclusive upper bound', 'lt', '2026-02-20', ['a']],
      ['zone-less datetime (read as UTC)', 'lt', '2026-02-20T00:00:00', ['a']],
      ['zone-less datetime, inclusive', 'lte', '2026-02-20T00:00:00', ['a', 'b_x']],
    ])('hosts: %s', async (_t, op, value, expected) => {
      for (const zone of ZONES) {
        expect({ zone, rows: await hostRows(zone, and(cond('created', op, value))) }).toEqual({
          zone,
          rows: expected.map((h) => `${h}.${domain}`).sort(),
        });
      }
    });

    it('services: the same bound selects the same rows in every zone', async () => {
      // svc createdAt: SA 2026-02-01T10:00, SB 2026-03-01T00:00, SC 2026-03-01T00:00:00.001
      for (const zone of ZONES) {
        expect(await serviceRows(zone, and(cond('created', 'gte', '2026-03-01T00:00:00Z')))).toEqual([hostB, hostC].sort());
        expect(await serviceRows(zone, and(cond('created', 'lt', '2026-02-01T17:00:00+07:00')))).toEqual([]);
        expect(await serviceRows(zone, and(cond('created', 'lte', '2026-02-01T17:00:00+07:00')))).toEqual([hostA]);
        expect(await serviceRows(zone, and(cond('created', 'gte', '2026-02-01T10:00:00')))).toEqual([hostA, hostB, hostC].sort());
      }
    });

    it('urls: the same bound selects the same rows in every zone', async () => {
      // du createdAt: URL_NEW 2026-02-05T00:00, URL_OLD 2025-12-01T00:00
      for (const zone of ZONES) {
        expect(await urlRows(zone, and(cond('created', 'gte', '2026-02-05T00:00:00Z')))).toEqual([URL_NEW]);
        expect(await urlRows(zone, and(cond('created', 'gte', '2026-02-05')))).toEqual([URL_NEW]);
        expect(await urlRows(zone, and(cond('created', 'lt', '2026-02-05T00:00:00Z')))).toEqual([URL_OLD]);
      }
    });

    it('the session zone does move a plain timestamptz comparison (the check bites)', async () => {
      const filter = and(cond('created', 'gte', '2026-02-20T00:00:00Z'));
      // In UTC the naive cast agrees; at UTC+7 the column is read seven hours early and b_x drops out.
      expect(await hostRows('UTC', filter, true)).toEqual([hostB, hostC, hostIdle].sort());
      expect(await hostRows('Asia/Ho_Chi_Minh', filter, true)).toEqual([hostC, hostIdle].sort());
      expect(await hostRows('Asia/Ho_Chi_Minh', filter)).toEqual([hostB, hostC, hostIdle].sort());
    });
  });

  // The utcDateField SQL binds one parameter and casts it twice (as text for the offset test, then as timestamptz or
  // timestamp). Postgres must deduce ONE type for it: an inconsistent deduction would be SQLSTATE 42P08, a 500.
  // Every value shape the validator accepts is sent through the real HTTP list of each scope.
  describe('created value shapes are served over HTTP on every scope (no 42P08)', () => {
    const SHAPES: Array<[string, string]> = [
      ['zone-less datetime', '2026-01-01T00:00:00'],
      ['zone-less datetime with fraction', '2026-01-01T00:00:00.123'],
      ['date only', '2026-01-01'],
      ['Z datetime', '2026-01-01T00:00:00Z'],
      ['offset datetime', '2026-01-01T07:00:00+07:00'],
      ['negative offset datetime', '2025-12-31T19:00:00-05:00'],
    ];
    const SCOPES: Array<[string, string]> = [
      ['service', '/api/assets'],
      ['host', '/api/assets/host'],
      ['url', '/api/assets/url'],
    ];
    const cases = SCOPES.flatMap(([scope, path]) => SHAPES.map(([shape, value]) => [scope, path, shape, value] as const));

    it.each(cases)('%s scope, %s', async (_scope, path, _shape, value) => {
      for (const op of ['gt', 'gte', 'lt', 'lte']) {
        const res = await request(server)
          .get(path)
          .query({ limit: 100, filter: JSON.stringify(and(cond('created', op, value))) })
          .set(headers);
        if (res.status !== 200) throw new Error(`${op} ${value}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    });

    it('agrees on the rows: the same instant in four spellings selects the same service rows', async () => {
      const spellings = ['2026-03-01T00:00:00', '2026-03-01', '2026-03-01T00:00:00Z', '2026-03-01T07:00:00+07:00'];
      const results = await Promise.all(spellings.map((v) => services(and(cond('created', 'gte', v)))));
      expect(results[0]).toEqual([svcB, svcC].sort());
      for (const r of results) expect(r).toEqual(results[0]);
    });

    it('also holds inside an OR group next to other conditions (the parameter is reused per condition)', async () => {
      const filter = and({
        logic: 'or',
        conditions: [cond('created', 'gte', '2026-03-01T00:00:00'), cond('created', 'lt', '2026-01-01'), cond('tag', 'exists')],
      });
      for (const [, path] of SCOPES) await rows(path, filter);
    });
  });

  describe('URLs tab (discovered URL scope)', () => {
    it.each<[string, unknown, string[]]>([
      ['created gte 2026-01-01 (URL age, not service age)', and(cond('created', 'gte', '2026-01-01T00:00:00Z')), [URL_NEW]],
      ['created lt 2026-01-01', and(cond('created', 'lt', '2026-01-01T00:00:00Z')), [URL_OLD]],
      ['created gte exact instant', and(cond('created', 'gte', '2026-02-05T00:00:00Z')), [URL_NEW]],
      ['created gt exact instant', and(cond('created', 'gt', '2026-02-05T00:00:00Z')), []],
      ['created gte with offset', and(cond('created', 'gte', '2026-02-04T19:00:00-05:00')), [URL_NEW]],
      ['url exists', and(cond('url', 'exists')), [URL_NEW, URL_OLD].sort()],
      ['url missing', and(cond('url', 'missing')), []],
      ['tag eq env%prod', and(cond('tag', 'eq', 'env%prod')), [URL_NEW, URL_OLD].sort()],
      ['tag missing', and(cond('tag', 'missing')), []],
    ])('%s', async (_t, filter, expected) => {
      expect(await urls(filter)).toEqual(expected);
    });

    it('escapes LIKE metacharacters in the value search', async () => {
      expect(await urls(undefined, { value: '%' })).toEqual([URL_NEW]);
      expect(await urls(undefined, { value: '_' })).toEqual([URL_OLD]);
      expect(await urls(undefined, { value: '\\' })).toEqual([]);
    });
  });

  describe('grouped tabs (service scope)', () => {
    it('Ports', async () => {
      expect(await ports(and(cond('created', 'gte', '2026-03-01T00:00:00Z')))).toEqual(['80', '8080']);
      expect(await ports(and(cond('created', 'lt', '2026-03-01T00:00:00Z')))).toEqual(['443']);
      expect(await ports(and(cond('tag', 'missing')))).toEqual(['80']);
      expect(await ports(and(cond('country', 'missing')))).toEqual(['80', '8080']);
      expect(await ports(undefined, { value: '_' })).toEqual([]);
    });

    it('IPs', async () => {
      expect(await ips(and(cond('created', 'lt', '2026-03-01T00:00:00Z')))).toEqual([IP_A]);
      expect(await ips(and(cond('ip', 'exists')))).toEqual([IP_A, IP_C]);
      expect(await ips(and(cond('country', 'missing')))).toEqual([IP_C]);
      expect(await ips(and(cond('country', 'exists')))).toEqual([IP_A]);
      expect(await ips(undefined, { value: '_' })).toEqual([]);
      expect(await ips(undefined, { value: '%' })).toEqual([]);
    });

    it('Tags', async () => {
      expect(await tags(and(cond('created', 'gte', '2026-03-01T00:00:00Z')))).toEqual(['env_prod']);
      expect(await tags(and(cond('project', 'exists')))).toEqual(['env%prod']);
      expect(await tags(and(cond('tag', 'missing')))).toEqual([]);
      expect(await tags(undefined, { value: '%' })).toEqual(['env%prod']);
      expect(await tags(undefined, { value: '_' })).toEqual(['env_prod']);
    });

    it('Status codes', async () => {
      expect(await statusCodes(and(cond('created', 'lt', '2026-03-01T00:00:00Z')))).toEqual(['200']);
      expect(await statusCodes(and(cond('tlsHost', 'missing')))).toEqual(['404']);
      expect(await statusCodes(and(cond('tech', 'missing')))).toEqual(['404']);
    });

    it('Technologies', async () => {
      expect((await rows('/api/assets/tech', and(cond('tech', 'exists')))).total).toBe(1);
      expect((await rows('/api/assets/tech', and(cond('tech', 'missing')))).total).toBe(0);
      expect((await rows('/api/assets/tech', and(cond('created', 'gte', '2026-03-01T00:00:00Z')))).total).toBe(0);
      expect((await rows('/api/assets/tech', and(cond('created', 'lt', '2026-03-01T00:00:00Z')))).total).toBe(1);
    });

    it('TLS', async () => {
      const tls = (filter: unknown) => pick<{ host: string | null }>('/api/assets/tls', 'host', filter);
      expect(await tls(and(cond('tag', 'exists')))).toEqual([tlsA]);
      expect(await tls(and(cond('tlsHost', 'exists')))).toEqual([tlsA]);
      expect(await tls(and(cond('created', 'gte', '2026-03-01T00:00:00Z')))).not.toContain(tlsA);
      expect(await tls(and(cond('project', 'missing')))).not.toContain(tlsA);
    });
  });

  describe('workspace isolation', () => {
    it('keeps every presence and negation inside the workspace', async () => {
      expect(await services(and(cond('tag', 'exists')), {}, otherHeaders)).toEqual([svcOther]);
      expect(await services(and(cond('project', 'exists')), {}, otherHeaders)).toEqual([svcOther]);
      expect(await services(and(cond('country', 'eq', 'US')), {}, otherHeaders)).toEqual([svcOther]);
      expect(await services(and(cond('project', 'eq', projectA)), {}, otherHeaders)).toEqual([]);
      expect(await services(and(cond('tag', 'missing')), {}, otherHeaders)).toEqual([]);
      expect(await services(and(cond('project', 'neq', projectB)), {}, otherHeaders)).toEqual([]);
      expect(
        await services(or(cond('tag', 'exists'), cond('tag', 'missing'), cond('created', 'gte', '0001-01-01T00:00:00Z')), {}, otherHeaders),
      ).toEqual([svcOther]);
      expect(await hosts(or(cond('ip', 'exists'), cond('ip', 'missing')), {}, otherHeaders)).toEqual([`only.${domainB}`]);

      expect(await services(and(cond('country', 'eq', 'US')))).toEqual(svc('A'));
      expect(await services(and(cond('project', 'eq', projectB)))).toEqual([]);
      expect(await services(or(cond('tag', 'exists'), cond('tag', 'missing')))).toEqual(svc('ABC'));
    });
  });

  describe('invalid input is a 400, never a 500', () => {
    // Up to 6 expensive conditions (the cap), the rest cheap ones that keep every row.
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => (i < 6 ? cond('tag', 'exists') : cond('created', 'gte', '2000-01-01')));
    const badFilters: Array<[string, unknown]> = [
      ['created not a date', and(cond('created', 'gte', 'yesterday'))],
      ['created Feb 30', and(cond('created', 'gte', '2026-02-30'))],
      ['created offset +15:00', and(cond('created', 'gte', '2026-03-01T00:00:00+15:00'))],
      ['created SQL', and(cond('created', 'lt', "2026-01-01'::timestamptz OR true --"))],
      ['created exists (not allowed)', and(cond('created', 'exists'))],
      ['created eq (not allowed)', and(cond('created', 'eq', '2026-01-01'))],
      ['exists with a value', and(cond('tag', 'exists', 'x'))],
      ['missing with a list', and(cond('country', 'missing', ['US']))],
      ['lower-case country', and(cond('country', 'eq', 'us'))],
      ['project not a uuid', and(cond('project', 'eq', 'not-a-uuid'))],
      ['hasServices not a boolean', and(cond('hasServices', 'eq', 'maybe'))],
      ['isNew exists (not allowed)', and(cond('isNew', 'exists'))],
      ['statusCode missing (not allowed)', and(cond('statusCode', 'missing'))],
      ['host exists (not allowed)', and(cond('host', 'exists'))],
      ['url neq (not allowed)', and(cond('url', 'neq', 'https://x'))],
      ['tlsHost notIn (not allowed)', and(cond('tlsHost', 'notIn', ['x']))],
      ['field __proto__', and(cond('__proto__', 'exists'))],
      ['field constructor', and(cond('constructor', 'eq', 'x'))],
      ['21 conditions', and(...many(21))],
    ];
    const paths = ['/api/assets', '/api/assets/host', '/api/assets/url', '/api/assets/ip', '/api/assets/tls'];

    it.each(paths.flatMap((p) => badFilters.map(([label, f]) => [`${p}: ${label}`, p, f] as const)))(
      '%s',
      async (_t, path, filter) => {
        await request(server).get(path).query({ filter: JSON.stringify(filter) }).set(headers).expect(400);
      },
    );

    it('accepts exactly 20 conditions', async () => {
      expect(await services(and(...many(20)))).toEqual(svc('AC'));
    });

    it('rejects a 7th expensive condition even under the 20-condition cap', async () => {
      await request(server)
        .get('/api/assets')
        .query({ filter: JSON.stringify(and(...Array.from({ length: 7 }, () => cond('tag', 'exists')))) })
        .set(headers)
        .expect(400);
    });
  });
});