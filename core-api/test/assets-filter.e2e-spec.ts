import type { App } from 'supertest/types';
import type { DataSource } from 'typeorm';
import * as request from 'supertest';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { QueryFailedError, SelectQueryBuilder } from 'typeorm';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * Compiled asset filter tree (every field x allowed operator) against real
 * Postgres, through the real HTTP pipeline.
 */
describe('Asset filter tree (e2e)', () => {
  jest.setTimeout(120_000);

  let app: TestApp;
  let server: App;
  let dataSource: DataSource;
  let headers: Record<string, string>;
  let otherHeaders: Record<string, string>;
  let workspaceIds: string[] = [];
  let userIds: string[] = [];

  const domain = `e2e-filter-${Date.now()}.example.com`;
  const hostA = `alpha.${domain}`;
  const hostB = `beta.${domain}`;
  let svcA: string;
  let svcB: string;
  let groupId: string;

  const insertOne = async (sql: string, params: unknown[]): Promise<string> => {
    const rows: { id: string }[] = await dataSource.query(sql, params);
    return rows[0].id;
  };

  const seedService = async (
    targetId: string,
    s: {
      host: string;
      port: string;
      ip: string;
      tech: [string, string | null];
      url: string;
      status: number;
      tls: string;
      tag: string;
      title?: string;
    },
  ) => {
    const assetId = await insertOne(
      `INSERT INTO assets (value, "targetId", "isPrimary") VALUES ($1, $2, false) RETURNING id`,
      [s.host, targetId],
    );
    const serviceId = await insertOne(
      `INSERT INTO asset_services (value, port, "assetId") VALUES ($1, $2, $3) RETURNING id`,
      [s.host, s.port, assetId],
    );
    const respId = await insertOne(
      `INSERT INTO http_responses ("assetServiceId", failed, status_code, title) VALUES ($1, false, $2, $3) RETURNING id`,
      [serviceId, s.status, s.title ?? null],
    );
    await dataSource.query(
      `INSERT INTO ip_observations ("assetId", ip, source) VALUES ($1, $2, 'dns_a')`,
      [assetId, s.ip],
    );
    await dataSource.query(
      `INSERT INTO http_response_technologies ("httpResponseId", "assetServiceId", name, version) VALUES ($1, $2, $3, $4)`,
      [respId, serviceId, s.tech[0], s.tech[1]],
    );
    await dataSource.query(
      `INSERT INTO discovered_urls (url, "assetServiceId") VALUES ($1, $2)`,
      [s.url, serviceId],
    );
    await dataSource.query(
      `INSERT INTO http_status_codes ("httpResponseId", "assetServiceId", "statusCode", "isPrimary") VALUES ($1, $2, $3, true)`,
      [respId, serviceId, s.status],
    );
    await dataSource.query(
      `INSERT INTO tls_certificates ("httpResponseId", "assetServiceId", host) VALUES ($1, $2, $3)`,
      [respId, serviceId, s.tls],
    );
    await dataSource.query(
      `INSERT INTO asset_services_tags (tag, "assetServiceId") VALUES ($1, $2)`,
      [s.tag, serviceId],
    );
    return { assetId, serviceId };
  };

  const listIds = async (
    path: string,
    filter?: unknown,
    extra: Record<string, string> = {},
    hdrs = headers,
  ): Promise<string[]> => {
    const res = await request(server)
      .get(path)
      .query({
        limit: 50,
        ...extra,
        ...(filter === undefined ? {} : { filter: JSON.stringify(filter) }),
      })
      .set(hdrs)
      .expect(200);
    return (res.body as { data: { id: string }[] }).data.map((r) => r.id);
  };

  const and = (...items: unknown[]) => ({ logic: 'and', items });

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;

    const ctx = await createUserWithWorkspace(app.server, 'filter');
    headers = ctx.headers;
    const ctx2 = await createUserWithWorkspace(app.server, 'filter2');
    otherHeaders = ctx2.headers;
    workspaceIds = [ctx.workspace.id, ctx2.workspace.id];
    userIds = [ctx.user.userId, ctx2.user.userId];

    const targetId = await insertOne(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domain, ctx.workspace.id],
    );
    const a = await seedService(targetId, {
      host: hostA,
      port: '8080',
      ip: '192.0.2.10',
      tech: ['Nginx', '1.25'],
      url: `https://${hostA}/login`,
      status: 200,
      tls: `tls-a.${domain}`,
      tag: 'env%prod',
      title: 'Admin Login',
    });
    const b = await seedService(targetId, {
      host: hostB,
      port: '9090',
      ip: '198.51.100.20',
      tech: ['Apache', null],
      url: `https://${hostB}/admin`,
      status: 404,
      tls: `tls-b.${domain}`,
      tag: 'env_prod',
    });
    svcA = a.serviceId;
    svcB = b.serviceId;

    groupId = await insertOne(
      `INSERT INTO projects (name, "workspaceId") VALUES ($1, $2) RETURNING id`,
      ['e2e-filter-group', ctx.workspace.id],
    );
    await dataSource.query(
      `INSERT INTO project_assets ("projectId", "assetId") VALUES ($1, $2)`,
      [groupId, a.assetId],
    );
  });

  afterAll(async () => {
    await cleanupE2eData(dataSource, { workspaceIds, userIds });
    await closeTestApp(app.app);
  });

  type Case = [string, string, string | string[], 'A' | 'B' | 'AB' | ''];
  const cases = (): Case[] => [
    ['host', 'eq', hostA, 'A'],
    ['host', 'neq', hostA, 'B'],
    ['host', 'contains', 'alpha', 'A'],
    ['host', 'notContains', 'alpha', 'B'],
    ['host', 'in', [hostA, 'nope.example.com'], 'A'],
    ['host', 'notIn', [hostA], 'B'],
    ['port', 'eq', '8080', 'A'],
    ['port', 'neq', '8080', 'B'],
    ['port', 'in', ['8080', '1'], 'A'],
    ['port', 'notIn', ['8080'], 'B'],
    ['ip', 'eq', '192.0.2.10', 'A'],
    ['ip', 'neq', '192.0.2.10', 'B'],
    ['ip', 'in', ['192.0.2.10', '10.9.9.9'], 'A'],
    ['ip', 'notIn', ['192.0.2.10'], 'B'],
    ['ip', 'inSubnet', ['192.0.2.0/24'], 'A'],
    ['ip', 'inSubnet', ['192.0.2.77/24'], 'A'],
    ['ip', 'inSubnet', ['192.0.2.0/24', '198.51.100.0/24'], 'AB'],
    ['tech', 'eq', 'Nginx', 'A'],
    ['tech', 'eq', 'Nginx:1.25', 'A'],
    ['tech', 'neq', 'Nginx', 'B'],
    ['tech', 'contains', 'ngi', 'A'],
    ['tech', 'in', ['Nginx:1.25'], 'A'],
    ['tech', 'notIn', ['Nginx'], 'B'],
    ['url', 'eq', `https://${hostA}/login`, 'A'],
    ['url', 'in', [`https://${hostA}/login`, 'https://nope/x'], 'A'],
    ['url', 'notIn', [`https://${hostA}/login`], 'B'],
    ['url', 'contains', 'login', 'A'],
    ['url', 'notContains', 'login', 'B'],
    ['title', 'eq', 'Admin Login', 'A'],
    ['title', 'neq', 'Admin Login', 'B'],
    ['title', 'contains', 'login', 'A'],
    ['title', 'notContains', 'login', 'B'],
    ['title', 'in', ['Admin Login'], 'A'],
    ['title', 'notIn', ['Admin Login'], 'B'],
    ['title', 'exists', '', 'A'],
    ['title', 'missing', '', 'B'],
    ['statusCode', 'eq', '200', 'A'],
    ['statusCode', 'neq', '200', 'B'],
    ['statusCode', 'in', ['200', '301'], 'A'],
    ['statusCode', 'notIn', ['200'], 'B'],
    ['tlsHost', 'eq', `tls-a.${domain}`, 'A'],
    ['tlsHost', 'neq', `tls-a.${domain}`, 'B'],
    ['tlsHost', 'contains', 'tls-a', 'A'],
    ['tlsHost', 'in', [`tls-a.${domain}`], 'A'],
    ['tag', 'eq', 'env%prod', 'A'],
    ['tag', 'neq', 'env%prod', 'B'],
    ['tag', 'contains', 'env', 'AB'],
    ['tag', 'in', ['env%prod'], 'A'],
    ['tag', 'notIn', ['env%prod'], 'B'],
    // LIKE metacharacters are literal.
    ['tag', 'contains', '%', 'A'],
    ['tag', 'contains', '_', 'B'],
    ['tag', 'contains', 'v%p', 'A'],
    ['tag', 'contains', 'v_p', 'B'],
    ['host', 'contains', '%', ''],
    ['project', 'eq', 'GROUP', 'A'],
    ['project', 'neq', 'GROUP', 'B'],
    ['project', 'in', ['GROUP'], 'A'],
    ['project', 'notIn', ['GROUP'], 'B'],
  ];

  const expected = (e: string) => [
    ...(e.includes('A') ? [svcA] : []),
    ...(e.includes('B') ? [svcB] : []),
  ];
  const resolve = (v: string | string[]) =>
    Array.isArray(v) ? v.map((x) => (x === 'GROUP' ? groupId : x)) : v === 'GROUP' ? groupId : v;

  it.each(cases().map((c) => [`${c[0]} ${c[1]} ${JSON.stringify(c[2])}`, c]))(
    '%s',
    async (_name, c) => {
      const [field, op, value, exp] = c;
      const ids = await listIds(
        '/api/assets',
        and({ field, op, value: resolve(value) }),
      );
      expect([...ids].sort()).toEqual(expected(exp).sort());
    },
  );

  it('supports an OR group inside an AND root', async () => {
    const filter = and(
      { field: 'port', op: 'in', value: ['8080', '9090'] },
      {
        logic: 'or',
        conditions: [
          { field: 'host', op: 'eq', value: hostA },
          { field: 'statusCode', op: 'eq', value: '404' },
        ],
      },
    );
    expect((await listIds('/api/assets', filter)).sort()).toEqual(
      [svcA, svcB].sort(),
    );
    const narrowed = and(
      { field: 'port', op: 'eq', value: '9090' },
      {
        logic: 'or',
        conditions: [
          { field: 'host', op: 'eq', value: hostA },
          { field: 'tag', op: 'eq', value: 'env%prod' },
        ],
      },
    );
    expect(await listIds('/api/assets', narrowed)).toEqual([]);
  });

  it('keeps legacy params working and ANDs them with the filter', async () => {
    expect(await listIds('/api/assets', undefined, { hosts: hostA })).toEqual([
      svcA,
    ]);
    expect(
      await listIds(
        '/api/assets',
        and({ field: 'host', op: 'eq', value: hostB }),
        { hosts: hostA },
      ),
    ).toEqual([]);
    expect(
      await listIds(
        '/api/assets',
        and({ field: 'port', op: 'eq', value: '8080' }),
        { hosts: hostA },
      ),
    ).toEqual([svcA]);
  });

  it('serves /tls and /tags with a filter', async () => {
    const tls = await request(server)
      .get('/api/assets/tls')
      .query({
        filter: JSON.stringify(and({ field: 'host', op: 'eq', value: hostA })),
      })
      .set(headers)
      .expect(200);
    const tlsHosts = (tls.body as { data: { host: string }[] }).data.map(
      (r) => r.host,
    );
    expect(tlsHosts).toEqual([`tls-a.${domain}`]);

    const tags = await request(server)
      .get('/api/assets/tags')
      .set(headers)
      .expect(200);
    const rows = (
      tags.body as { data: { tag: string; assetCount: number | string }[] }
    ).data;
    expect(rows.map((r) => r.tag).sort()).toEqual(['env%prod', 'env_prod']);
    expect(Number(rows.find((r) => r.tag === 'env%prod')?.assetCount)).toBe(1);

    const filtered = await request(server)
      .get('/api/assets/tags')
      .query({
        filter: JSON.stringify(and({ field: 'host', op: 'eq', value: hostA })),
      })
      .set(headers)
      .expect(200);
    expect(
      (filtered.body as { data: { tag: string }[] }).data.map((r) => r.tag),
    ).toEqual(['env%prod']);
  });

  it.each(['ip', 'host', 'port', 'url', 'tech', 'status-code'])(
    'serves grouped endpoint /%s with a filter',
    async (path) => {
      await request(server)
        .get(`/api/assets/${path}`)
        .query({
          limit: 50,
          filter: JSON.stringify(
            and(
              { field: 'host', op: 'contains', value: 'alpha' },
              { field: 'tag', op: 'contains', value: 'env' },
            ),
          ),
        })
        .set(headers)
        .expect(200);
    },
  );

  it.each([
    ['malformed JSON', '{bad'],
    [
      'unknown field',
      JSON.stringify(and({ field: 'nope', op: 'eq', value: 'a' })),
    ],
    [
      'bad CIDR',
      JSON.stringify(and({ field: 'ip', op: 'inSubnet', value: ['1.2.3.4/99'] })),
    ],
    [
      'IPv6 zone id',
      JSON.stringify(and({ field: 'ip', op: 'eq', value: 'fe80::1%eth0' })),
    ],
    [
      'disallowed operator',
      JSON.stringify(and({ field: 'port', op: 'contains', value: '80' })),
    ],
  ])('rejects %s with 400', async (_n, raw) => {
    await request(server)
      .get('/api/assets')
      .query({ filter: raw })
      .set(headers)
      .expect(400);
  });

  it('isolates workspaces', async () => {
    const filter = {
      logic: 'or',
      items: [
        { field: 'host', op: 'eq', value: hostA },
        { field: 'host', op: 'neq', value: hostA },
        { field: 'tag', op: 'contains', value: 'env' },
      ],
    };
    expect(await listIds('/api/assets', filter, {}, otherHeaders)).toEqual([]);
    expect(await listIds('/api/assets', undefined, {}, otherHeaders)).toEqual(
      [],
    );
  });
  describe('hardening', () => {
    it.each([
      ['value with a NUL byte', 'value=%00'],
      ['value over 255 characters', `value=${'a'.repeat(256)}`],
      ['search with a NUL byte', 'search=%00'],
      ['a legacy host with a NUL byte', 'hosts=a%00b'],
      ['more than 50 legacy hosts', Array.from({ length: 51 }, (_, i) => `hosts=h${i}`).join('&')],
      ['a legacy tech over 255 characters', `techs=${'a'.repeat(256)}`],
      ['a non-numeric legacy port', 'ports=abc'],
      ['a legacy port out of range', 'ports=70000'],
      ['a non-numeric legacy status code', 'statusCodes=x'],
      ['a legacy IPv6 zone id', 'ipAddresses=fe80::1%25eth0'],
      ['a plain legacy IP that is not one', 'ipAddresses=300.1.1.1'],
    ])('rejects %s with 400, not a database 500', async (_name, qs) => {
      for (const path of ['/api/assets', '/api/assets/host', '/api/assets/port', '/api/assets/tags']) {
        await request(server).get(`${path}?${qs}`).set(headers).expect(400);
      }
    });

    it('still accepts valid legacy params', async () => {
      await request(server)
        .get('/api/assets?hosts=a.example.com&ports=80&ports=443&statusCodes=200&ipAddresses=10.0.0.1&techs=nginx&isNew=false')
        .set(headers)
        .expect(200);
    });

    it('counts the legacy params against the 20-condition cap of the filter', async () => {
      const legacy = 'hosts=a.example.com&ports=80&ipAddresses=10.0.0.1&techs=nginx&urls=https%3A%2F%2Fe.com&statusCodes=200&tlsHosts=a.example.com&isNew=true';
      const cheap = (n: number) => and(...Array.from({ length: n }, () => ({ field: 'port', op: 'eq', value: '80' })));
      // 8 legacy conditions + 12 = 20
      await request(server).get(`/api/assets?${legacy}`).query({ filter: JSON.stringify(cheap(12)) }).set(headers).expect(200);
      const res = await request(server).get(`/api/assets?${legacy}`).query({ filter: JSON.stringify(cheap(13)) }).set(headers).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/more than 20 conditions/);
    });

    it('counts the legacy params against the expensive-condition cap', async () => {
      // legacy ip, tech, url, statusCode, tlsHost and isNew are expensive: 6 already
      const legacy = 'ipAddresses=10.0.0.1&techs=nginx&urls=https%3A%2F%2Fe.com&statusCodes=200&tlsHosts=a.example.com&isNew=true';
      const res = await request(server)
        .get(`/api/assets?${legacy}`)
        .query({ filter: JSON.stringify(and({ field: 'tag', op: 'exists' })) })
        .set(headers)
        .expect(400);
      expect(JSON.stringify(res.body)).toMatch(/expensive/);
    });

    it('rejects more than 6 expensive conditions, accepts 6', async () => {
      const heavy = (n: number) => and(...Array.from({ length: n }, () => ({ field: 'tag', op: 'exists' })));
      await request(server).get('/api/assets').query({ filter: JSON.stringify(heavy(6)) }).set(headers).expect(200);
      await request(server).get('/api/assets').query({ filter: JSON.stringify(heavy(7)) }).set(headers).expect(400);
    });

    const LISTS = [
      '/api/assets', '/api/assets/host', '/api/assets/ip', '/api/assets/port', '/api/assets/url',
      '/api/assets/tech', '/api/assets/status-code', '/api/assets/tags', '/api/assets/tls',
    ];

    it.each([
      ['page=1e300', 'page=1e300'],
      ['page=1.5', 'page=1.5'],
      ['page=abc', 'page=abc'],
      ['page=0', 'page=0'],
      ['page=10001', 'page=10001'],
      ['limit=1e3x', 'limit=1e3x'],
      ['limit=101', 'limit=101'],
      ['limit=2.5', 'limit=2.5'],
      ['a repeated page', 'page=1&page=2'],
      ['a non-uuid target', 'targetIds=abc'],
      ['a non-uuid among targets', 'targetIds=11111111-1111-4111-8111-111111111111&targetIds=nope'],
      ['startDate Feb 30', 'startDate=2026-02-30'],
      ['endDate Feb 30', 'endDate=2026-02-30'],
      ['startDate as a week date', 'startDate=2026-W01-1'],
      ['endDate as an ordinal date', 'endDate=2026-031'],
      ['endDate as free text', 'endDate=tomorrow'],
      ['sortOrder sideways', 'sortOrder=sideways'],
      ['a lower-case sortOrder', 'sortOrder=desc'],
      ['a bidi override in value', `value=a${encodeURIComponent('\u202E')}b`],
      ['a line separator in search', `search=a${encodeURIComponent('\u2028')}b`],
      ['a bidi isolate in a legacy host', `hosts=a${encodeURIComponent('\u2067')}b`],
    ])('rejects %s with 400, never a 500, on every list', async (_name, qs) => {
      // The TLS list has no `value` param (the global whitelist strips it).
      const paths = qs.startsWith('value=') ? LISTS.filter((p) => p !== '/api/assets/tls') : LISTS;
      for (const path of paths) {
        const res = await request(server).get(`${path}?${qs}`).set(headers);
        if (res.status !== 400) throw new Error(`${path}?${qs}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    });

    it('rejects a TLS cert host filter with a NUL byte, a bidi override or too many entries', async () => {
      await request(server).get('/api/assets/tls?hosts=a%00b').set(headers).expect(400);
      await request(server).get(`/api/assets/tls?hosts=a${encodeURIComponent('\u202E')}b`).set(headers).expect(400);
      await request(server)
        .get(`/api/assets/tls?${Array.from({ length: 51 }, (_, i) => `hosts=h${i}`).join('&')}`)
        .set(headers)
        .expect(400);
    });

    it.each([
      ['a date', '2026-01-01'],
      ['a UTC date-time', '2026-01-01T10:00:00Z'],
      ['a zone-less date-time', '2026-01-01T10:00:00'],
      ['an offset date-time', '2026-01-01T10:00:00+07:00'],
    ])('serves %s as startDate and endDate on every list (the endDate bound is never malformed)', async (_name, value) => {
      for (const path of LISTS) {
        const res = await request(server).get(path).query({ startDate: value, endDate: value }).set(headers);
        if (res.status !== 200) throw new Error(`${path} ${value}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    });

    it('serves the largest page and limit and the plain TLS search', async () => {
      for (const path of LISTS) {
        await request(server).get(path).query({ page: 10000, limit: 100 }).set(headers).expect(200);
      }
      await request(server).get('/api/assets/tls').query({ search: '50%_x' }).set(headers).expect(200);
    });

    describe('a database error never reaches the client', () => {
      const SQL = 'SELECT "secret_column" FROM "secret_table" WHERE "token" = $1';
      afterEach(() => jest.restoreAllMocks());

      const body500 = async (code: string | undefined) => {
        const driverError = Object.assign(new Error('invalid input value param-secret-value for column secret_column'), {
          ...(code ? { code } : {}),
          detail: 'Key (token)=(param-secret-value) conflicts',
          where: 'PL/pgSQL function secret_fn()',
        });
        jest
          .spyOn(SelectQueryBuilder.prototype, 'getRawOne')
          .mockRejectedValueOnce(new QueryFailedError(SQL, ['param-secret-value'], driverError));
        return request(server).get('/api/assets/tags').set(headers);
      };

      const expectNoDatabaseDetail = (text: string) => {
        for (const leak of [
          'SELECT', 'secret_column', 'secret_table', 'param-secret-value', 'secret_fn', 'QueryFailedError',
          'node_modules', '.ts:', ' at ', 'stack', 'driverError', 'cause', 'parameters',
        ]) {
          expect(text).not.toContain(leak);
        }
      };

      it('answers an uncaught database error with the generic 500 and nothing else', async () => {
        const res = await body500('XX000');
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
        expectNoDatabaseDetail(res.text);
      });

      it('answers a database error with no code the same way', async () => {
        const res = await body500(undefined);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
        expectNoDatabaseDetail(res.text);
      });

      it('answers a cast error (22P02) with a fixed 400 message', async () => {
        const res = await body500('22P02');
        expect(res.status).toBe(400);
        expect(Object.keys(res.body as object).sort()).toEqual(['error', 'message', 'statusCode']);
        expectNoDatabaseDetail(res.text);
      });

      it('answers a unique violation (23505) with a fixed 409 message', async () => {
        const res = await body500('23505');
        expect(res.status).toBe(409);
        expectNoDatabaseDetail(res.text);
      });
    });

    describe('statement timeout', () => {
      const previous = process.env.LIST_QUERY_TIMEOUT_MS;
      afterEach(() => {
        if (previous === undefined) delete process.env.LIST_QUERY_TIMEOUT_MS;
        else process.env.LIST_QUERY_TIMEOUT_MS = previous;
      });

      it.each([
        ['/api/assets', 'asset_services'],
        ['/api/assets/host', 'assets'],
        ['/api/assets/ip', 'asset_services'],
        ['/api/assets/tags', 'asset_services'],
        ['/api/assets/port', 'asset_services'],
        ['/api/assets/url', 'asset_services'],
        ['/api/assets/tech', 'asset_services'],
        ['/api/assets/status-code', 'asset_services'],
        ['/api/assets/tls', 'asset_services'],
        ['/api/assets/graph', 'targets'],
        ['/api/assets/services/export', 'asset_services'],
      ])('cancels %s when its query cannot finish, answers 400 and recovers', async (path, table) => {
        // A table lock stands in for a pathological scan: the list query waits on it and only the timeout ends it.
        const blocker = dataSource.createQueryRunner();
        await blocker.startTransaction();
        try {
          await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
          process.env.LIST_QUERY_TIMEOUT_MS = '300';
          const started = Date.now();
          const res = await request(server).get(path).set(headers).expect(400);
          expect(Date.now() - started).toBeLessThan(5_000);
          expect(JSON.stringify(res.body)).toMatch(/too expensive/);
          // The cancelled query is a plain 400: no SQL, no driver message, no cause.
          expect(res.body).toEqual({
            statusCode: 400,
            error: 'Bad Request',
            message: 'The filter is too expensive to run; narrow it and try again',
          });
          expect(res.text).not.toMatch(/SELECT|statement timeout|canceling|57014|stack/i);
        } finally {
          await blocker.rollbackTransaction();
          await blocker.release();
        }

        delete process.env.LIST_QUERY_TIMEOUT_MS;
        await request(server).get(path).set(headers).expect(200);
      });
    });
  });
});
