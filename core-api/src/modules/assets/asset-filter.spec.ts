import { checkFilterSchema, FILTER_LIMITS } from '@/common/utils/filter-tree';
import {
  ASSET_FILTER_SCHEMA,
  compileAssetFilter,
  countryRowFilter,
  endOfDayBound,
  legacyConditions,
  legacyParamsToFilter,
  parseFilterParam,
  validateAssetFilter,
  validateLegacyParam,
} from './asset-filter';

const cond = (field: string, op: string, value?: unknown) =>
  value === undefined ? { field, op } : { field, op, value };
const root = (...items: unknown[]) => ({ logic: 'and', items });

describe('validateAssetFilter', () => {
  it.each([
    ['empty root', root()],
    ['host contains', root(cond('host', 'contains', 'api'))],
    ['port in', root(cond('port', 'in', ['80', '443']))],
    ['url in', root(cond('url', 'in', ['https://a/x']))],
    ['url notIn', root(cond('url', 'notIn', ['https://a/x']))],
    ['ip inSubnet with host bits', root(cond('ip', 'inSubnet', ['10.1.2.3/24']))],
    ['ip inSubnet v4+v6', root(cond('ip', 'inSubnet', ['10.0.0.0/8', '2001:db8::/32']))],
    ['ip eq', root(cond('ip', 'eq', '1.2.3.4'))],
    ['statusCode neq', root(cond('statusCode', 'neq', '404'))],
    ['project in', root(cond('project', 'in', ['3f1c2a8e-6c1b-4d5e-9f00-0a1b2c3d4e5f']))],
    ['isNew true', root(cond('isNew', 'eq', 'true'))],
    ['isNew false', root(cond('isNew', 'eq', 'false'))],
    ['hasServices true', root(cond('hasServices', 'eq', 'true'))],
    ['hasServices false', root(cond('hasServices', 'eq', 'false'))],
    ['country eq', root(cond('country', 'eq', 'VN'))],
    ['country neq', root(cond('country', 'neq', 'US'))],
    ['country in', root(cond('country', 'in', ['VN', 'US']))],
    ['country notIn', root(cond('country', 'notIn', ['DE']))],
    ['or group', root(cond('host', 'eq', 'a'), { logic: 'or', conditions: [cond('tech', 'eq', 'nginx'), cond('tag', 'contains', 'prod')] })],
  ])('accepts %s', (_, input) => {
    expect(validateAssetFilter(input)).toBeNull();
  });

  it.each([
    ['not an object', 'host=a'],
    ['bad root logic', { logic: 'xor', items: [] }],
    ['unknown field', root(cond('password', 'eq', 'x'))],
    ['op not allowed for field', root(cond('port', 'contains', '80'))],
    ['inSubnet on host', root(cond('host', 'inSubnet', ['10.0.0.0/8']))],
    ['scalar op with array', root(cond('host', 'eq', ['a']))],
    ['list op with scalar', root(cond('host', 'in', 'a'))],
    ['empty list', root(cond('host', 'in', []))],
    ['empty string', root(cond('host', 'eq', ''))],
    ['too long string', root(cond('host', 'eq', 'a'.repeat(256)))],
    ['bad ip', root(cond('ip', 'eq', '999.1.1.1'))],
    ['isNew not a boolean', root(cond('isNew', 'eq', 'yes'))],
    ['isNew with a list op', root(cond('isNew', 'in', ['true']))],
    ['hasServices not a boolean', root(cond('hasServices', 'eq', 'yes'))],
    ['hasServices with a list op', root(cond('hasServices', 'in', ['true']))],
    ['country contains', root(cond('country', 'contains', 'V'))],
    ['country notContains', root(cond('country', 'notContains', 'V'))],
    ['country inSubnet', root(cond('country', 'inSubnet', ['10.0.0.0/8']))],
    ['country lower case', root(cond('country', 'eq', 'vn'))],
    ['country alpha-3', root(cond('country', 'eq', 'VNM'))],
    ['country with a digit', root(cond('country', 'eq', 'V1'))],
    ['country empty string', root(cond('country', 'eq', ''))],
    ['country one bad entry in a list', root(cond('country', 'in', ['VN', 'usa']))],
    ['country trailing newline', root(cond('country', 'eq', 'VN\n'))],
    ['bad cidr prefix', root(cond('ip', 'inSubnet', ['10.0.0.0/33']))],
    ['cidr without prefix', root(cond('ip', 'inSubnet', ['10.0.0.0']))],
    ['ipv6 zone id', root(cond('ip', 'eq', 'fe80::1%eth0'))],
    ['ipv6 zone id in cidr', root(cond('ip', 'inSubnet', ['fe80::1%eth0/64']))],
    ['bad port', root(cond('port', 'eq', '70000'))],
    ['bad status code', root(cond('statusCode', 'eq', '20'))],
    ['bad uuid', root(cond('project', 'eq', 'abc'))],
    ['nested group', root({ logic: 'or', conditions: [{ logic: 'and', conditions: [cond('host', 'eq', 'a')] }] })],
    ['empty group', root({ logic: 'or', conditions: [] })],
    ['51 values', root(cond('host', 'in', Array.from({ length: 51 }, (_, i) => `h${i}`)))],
    ['prototype key constructor', root(cond('constructor', 'eq', 'x'))],
    ['prototype key toString', root(cond('toString', 'eq', 'x'))],
    ['prototype key __proto__', root(cond('__proto__', 'eq', 'x'))],
    ['NUL in value', root(cond('host', 'eq', 'a\u0000b'))],
    ['21 conditions', root(...Array.from({ length: 21 }, () => cond('host', 'eq', 'a')))],
  ])('rejects %s', (_, input) => {
    expect(validateAssetFilter(input)).toEqual(expect.any(String));
  });

  it('names the failing path', () => {
    expect(validateAssetFilter(root(cond('host', 'eq', 'a'), cond('port', 'eq', 'x')))).toContain('items[1]');
  });
});

describe('parseFilterParam', () => {
  it('parses JSON strings', () => {
    expect(parseFilterParam('{"logic":"and","items":[]}')).toEqual({ logic: 'and', items: [] });
  });
  it('returns non-JSON input unchanged so the validator rejects it', () => {
    expect(parseFilterParam('{bad')).toBe('{bad');
  });
  it('passes undefined through', () => {
    expect(parseFilterParam(undefined)).toBeUndefined();
  });
});

describe('compileAssetFilter', () => {
  const compile = (...items: unknown[]) =>
    compileAssetFilter({ logic: 'and', items } as never, 'af');

  it('returns null for an empty filter', () => {
    expect(compile()).toBeNull();
  });

  it('eq binds a single-element array to = ANY', () => {
    expect(compile(cond('host', 'eq', 'a.com'))).toEqual({
      sql: '((asset.value = ANY(:af0)))',
      params: { af0: ['a.com'] },
    });
  });

  it('notIn negates the match', () => {
    const r = compile(cond('port', 'notIn', ['80', '443']));
    // asset_service.port can be NULL: the negation must stay a definite boolean.
    expect(r?.sql).toBe('(NOT COALESCE((asset_service.port = ANY(:af0)), false))');
    expect(r?.params).toEqual({ af0: ['80', '443'] });
  });

  it('contains escapes LIKE metacharacters', () => {
    const r = compile(cond('host', 'contains', '50%_off\\x'));
    expect(r?.sql).toBe('((asset.value ILIKE :af0))');
    expect(r?.params).toEqual({ af0: '%50\\%\\_off\\\\x%' });
  });

  it('inSubnet uses the inet containment operator', () => {
    const r = compile(cond('ip', 'inSubnet', ['10.0.0.0/8']));
    expect(r?.sql).toContain('io."ip" <<= ANY(CAST(:af0 AS inet[]))');
  });

  it('tag and project use their join tables', () => {
    expect(compile(cond('tag', 'eq', 'prod'))?.sql).toContain('FROM asset_services_tags ast');
    expect(compile(cond('project', 'eq', 'x'))?.sql).toContain('FROM project_assets pa');
  });

  it('combines a root AND with an OR group and numbers params uniquely', () => {
    const r = compile(
      cond('host', 'eq', 'a'),
      { logic: 'or', conditions: [cond('statusCode', 'eq', '200'), cond('url', 'notContains', 'admin')] },
    );
    expect(r?.sql).toMatch(/^\(\(asset\.value = ANY\(:af0\)\) AND \(\(.*:af1.*\) OR NOT COALESCE\(\(.*:af2.*\), false\)\)\)$/);
    expect(Object.keys(r?.params ?? {})).toEqual(['af0', 'af1', 'af2']);
  });

  it('judges isNew on the row each list is about', () => {
    const isNew = { logic: 'and', items: [cond('isNew', 'eq', 'true')] } as never;
    expect(compileAssetFilter(isNew, 'af')?.sql).toContain('run.id = asset_service."jobHistoryId"');
    expect(compileAssetFilter(isNew, 'af', 'asset')?.sql).toContain('run.id = asset."jobHistoryId"');
    expect(compileAssetFilter(isNew, 'af', 'url')?.sql).toContain('run.id = du."jobHistoryId"');
    // true keeps the fresh rows, false the others.
    expect(compileAssetFilter(isNew, 'af')?.sql).toContain("= ('true' = ANY(:af0))");
  });

  it('hasServices checks whether the host has any service row', () => {
    const r = compile(cond('hasServices', 'eq', 'false'));
    expect(r?.sql).toBe(
      `((EXISTS (SELECT 1 FROM asset_services hs WHERE hs."assetId" = asset.id) = ('true' = ANY(:af0))))`,
    );
    expect(r?.params).toEqual({ af0: ['false'] });
  });

  it('country matches assets with an asset IP located in the country, through a bound parameter', () => {
    const r = compile(cond('country', 'in', ['VN', 'US']));
    expect(r?.sql).toBe(
      `((EXISTS (SELECT 1 FROM ip_observations io JOIN ip_geolocations g ON g.ip = io.ip WHERE io."assetId" = asset.id AND io.source IN ('dns_a', 'dns_aaaa', 'target_ip', 'known_ip') AND g.status = 'RESOLVED' AND g."countryCode" = ANY(CAST(:af0 AS text[])))))`,
    );
    expect(r?.params).toEqual({ af0: ['VN', 'US'] });
  });

  it('country neq / notIn negate the asset-level match', () => {
    expect(compile(cond('country', 'neq', 'VN'))?.sql).toMatch(/^\(NOT COALESCE\(\(EXISTS \(SELECT 1 FROM ip_observations io JOIN ip_geolocations g/);
    expect(compile(cond('country', 'notIn', ['VN']))?.sql).toMatch(/^\(NOT COALESCE\(\(EXISTS/);
  });

  it('country never puts the value into the SQL text', () => {
    const r = compile(cond('country', 'eq', 'VN'));
    expect(r?.sql).not.toContain('VN');
  });

  it('never puts values into the SQL text', () => {
    const r = compile(cond('host', 'eq', "x' OR 1=1 --"));
    expect(r?.sql).not.toContain('1=1');
  });
});

describe('countryRowFilter', () => {
  const tree = (...items: unknown[]) => ({ logic: 'and', items }) as never;

  it('returns no restriction for a tree without country conditions', () => {
    expect(countryRowFilter(tree(cond('host', 'eq', 'a')))).toEqual([]);
    expect(countryRowFilter(tree())).toEqual([]);
  });

  it('returns no restriction when there is no filter', () => {
    expect(countryRowFilter(undefined)).toEqual([]);
  });

  it('extracts the codes of a top-level AND eq condition', () => {
    expect(countryRowFilter(tree(cond('host', 'eq', 'a'), cond('country', 'eq', 'VN')))).toEqual([['VN']]);
  });

  it('extracts the codes of a top-level AND in condition', () => {
    expect(countryRowFilter(tree(cond('country', 'in', ['VN', 'US'])))).toEqual([['VN', 'US']]);
  });

  it('keeps one code set per condition so ANDed conditions stay ANDed', () => {
    expect(
      countryRowFilter(tree(cond('country', 'eq', 'US'), cond('country', 'in', ['US', 'DE']))),
    ).toEqual([['US'], ['US', 'DE']]);
    // Contradicting conditions stay distinguishable from "no restriction".
    expect(countryRowFilter(tree(cond('country', 'eq', 'US'), cond('country', 'eq', 'DE')))).toEqual([
      ['US'],
      ['DE'],
    ]);
  });

  it('ignores neq and notIn (asset-level semantics only)', () => {
    expect(countryRowFilter(tree(cond('country', 'neq', 'VN')))).toEqual([]);
    expect(countryRowFilter(tree(cond('country', 'notIn', ['VN', 'US'])))).toEqual([]);
  });

  it('ignores conditions inside a group', () => {
    expect(
      countryRowFilter(
        tree({ logic: 'or', conditions: [cond('country', 'eq', 'VN'), cond('host', 'eq', 'a')] }),
      ),
    ).toEqual([]);
    expect(
      countryRowFilter(tree({ logic: 'and', conditions: [cond('country', 'eq', 'VN')] })),
    ).toEqual([]);
  });

  it('returns nothing when the root logic is OR', () => {
    expect(
      countryRowFilter({
        logic: 'or',
        items: [cond('country', 'eq', 'VN'), cond('host', 'eq', 'a')],
      } as never),
    ).toEqual([]);
  });
});

describe('legacyParamsToFilter', () => {
  it('returns undefined when no legacy params are set', () => {
    expect(legacyParamsToFilter({})).toBeUndefined();
  });
  it('maps each array param to an in condition', () => {
    expect(legacyParamsToFilter({ hosts: ['a'], ports: ['80'], tlsHosts: [] })).toEqual({
      logic: 'and',
      items: [cond('host', 'in', ['a']), cond('port', 'in', ['80'])],
    });
  });
  it('maps isNew=true to the condition the filter builder writes', () => {
    expect(legacyParamsToFilter({ isNew: true })).toEqual({
      logic: 'and',
      items: [cond('isNew', 'eq', 'true')],
    });
    expect(legacyParamsToFilter({ isNew: false })).toBeUndefined();
  });
});

describe('ASSET_FILTER_SCHEMA', () => {
  it('has the SQL fragment every allowed op needs', () => {
    expect(checkFilterSchema(ASSET_FILTER_SCHEMA)).toEqual([]);
    for (const scope of ['asset', 'url'] as const) {
      // The scoped schemas only differ in the isNew / created columns.
      expect(compileAssetFilter({ logic: 'and', items: [cond('created', 'gt', '2026-01-01')] } as never, 'af', scope)).not.toBeNull();
    }
  });
});

describe('NULL-safe negation of nullable asset columns', () => {
  const compile = (...items: unknown[]) => compileAssetFilter({ logic: 'and', items } as never, 'af');

  it('host neq / notIn keep rows whose value is NULL', () => {
    expect(compile(cond('host', 'neq', 'a'))?.sql).toBe('(NOT COALESCE((asset.value = ANY(:af0)), false))');
    expect(compile(cond('host', 'notIn', ['a']))?.sql).toBe('(NOT COALESCE((asset.value = ANY(:af0)), false))');
  });

  it('host notContains keeps rows whose value is NULL', () => {
    expect(compile(cond('host', 'notContains', 'a'))?.sql).toBe('(NOT COALESCE((asset.value ILIKE :af0), false))');
  });
});

describe('created field', () => {
  const tree = (...items: unknown[]) => ({ logic: 'and', items }) as never;

  it.each(['gt', 'gte', 'lt', 'lte'])('accepts %s with an ISO date or datetime', (op) => {
    expect(validateAssetFilter(root(cond('created', op, '2026-01-01')))).toBeNull();
    expect(validateAssetFilter(root(cond('created', op, '2026-01-01T10:00:00.000Z')))).toBeNull();
  });

  it.each([
    ['eq', root(cond('created', 'eq', '2026-01-01'))],
    ['in', root(cond('created', 'in', ['2026-01-01']))],
    ['exists', root(cond('created', 'exists'))],
    ['free text', root(cond('created', 'gt', 'yesterday'))],
    ['impossible date', root(cond('created', 'gt', '2026-04-31'))],
    ['SQL', root(cond('created', 'lt', "2026-01-01' OR 1=1"))],
  ])('rejects %s', (_, input) => {
    expect(validateAssetFilter(input)).toEqual(expect.any(String));
  });

  // The asset columns are `timestamp without time zone` holding UTC, so the bound is
  // turned into UTC wall-clock: a zoned value is converted, a zone-less one is read as UTC.
  const BOUND =
    "CASE WHEN CAST(:af0 AS text) ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN (CAST(:af0 AS timestamptz) AT TIME ZONE 'UTC') ELSE CAST(:af0 AS timestamp) END";

  it('is about the service on service-rooted lists', () => {
    expect(compileAssetFilter(tree(cond('created', 'gte', '2026-01-01')), 'af')).toEqual({
      sql: `((COALESCE(asset_service."createdAt" >= ${BOUND}, false)))`,
      params: { af0: '2026-01-01' },
    });
  });

  it('is about the host on the Hosts tab', () => {
    expect(compileAssetFilter(tree(cond('created', 'lt', '2026-01-01')), 'af', 'asset')?.sql).toBe(
      `((COALESCE(asset."createdAt" < ${BOUND}, false)))`,
    );
  });

  it('is about the discovered URL on the URLs tab', () => {
    expect(compileAssetFilter(tree(cond('created', 'gt', '2026-01-01')), 'af', 'url')?.sql).toBe(
      `((COALESCE(du."createdAt" > ${BOUND}, false)))`,
    );
  });

  it.each(['service', 'asset', 'url'] as const)('%s scope does not depend on the session TimeZone', (scope) => {
    const sql = compileAssetFilter(tree(cond('created', 'gte', '2026-01-01T10:00:00+07:00')), 'af', scope)?.sql ?? '';
    expect(sql).toContain("AT TIME ZONE 'UTC'");
    expect(sql).not.toMatch(/>= CAST\(:af0 AS timestamptz\)/);
  });
});

describe('exists / missing', () => {
  const FIELDS = ['tag', 'tech', 'url', 'tlsHost', 'ip', 'project', 'country'];
  const compile = (...items: unknown[]) => compileAssetFilter({ logic: 'and', items } as never, 'af');

  it.each(FIELDS.flatMap((f) => [[f, 'exists'], [f, 'missing']]))('accepts %s %s', (field, op) => {
    expect(validateAssetFilter(root(cond(field, op)))).toBeNull();
    expect(validateAssetFilter(root(cond(field, op, '')))).toBeNull();
  });

  it.each(FIELDS)('rejects a value on %s exists', (field) => {
    expect(validateAssetFilter(root(cond(field, 'exists', 'x')))).toEqual(expect.any(String));
    expect(validateAssetFilter(root(cond(field, 'missing', ['x'])))).toEqual(expect.any(String));
  });

  it.each(['host', 'port', 'statusCode', 'isNew', 'hasServices', 'created'])('is not offered on %s', (field) => {
    expect(validateAssetFilter(root(cond(field, 'missing')))).toEqual(expect.any(String));
  });

  it.each([
    ['tag', 'FROM asset_services_tags ast WHERE ast."assetServiceId" = asset_service.id'],
    ['tech', 'FROM http_response_technologies hrt WHERE hrt."httpResponseId" = latest_http_response.id'],
    ['url', 'FROM discovered_urls du WHERE du."assetServiceId" = asset_service.id'],
    ['tlsHost', 'FROM tls_certificates tc WHERE tc."httpResponseId" = latest_http_response.id'],
    ['ip', "FROM ip_observations io WHERE io.\"assetId\" = asset.id AND io.source IN ('dns_a', 'dns_aaaa', 'target_ip', 'known_ip')"],
    ['project', 'FROM project_assets pa WHERE pa."assetId" = asset.id'],
    ['country', 'JOIN ip_geolocations g ON g.ip = io.ip'],
  ])('%s presence uses an EXISTS on its source table, without params', (field, fragment) => {
    const exists = compile(cond(field, 'exists'));
    expect(exists?.sql).toContain(fragment);
    expect(exists?.sql).toMatch(/^\(\(EXISTS \(/);
    expect(exists?.params).toEqual({});
    const missing = compile(cond(field, 'missing'));
    expect(missing?.sql).toMatch(/^\(NOT COALESCE\(\(EXISTS \(/);
  });

  it('presence of the IP counts the same asset IP observations as the IP filter', () => {
    expect(compile(cond('ip', 'exists'))?.sql).toContain("io.source IN ('dns_a', 'dns_aaaa', 'target_ip', 'known_ip')");
  });

  it('country presence requires a RESOLVED geolocation, like the country filter', () => {
    expect(compile(cond('country', 'exists'))?.sql).toContain("g.status = 'RESOLVED'");
  });
});

describe('expensive asset conditions', () => {
  const many = (n: number, field: string, op: string, value?: unknown) =>
    Array.from({ length: n }, () => ({ field, op, ...(value === undefined ? {} : { value }) }));

  it.each([
    ['ip', 'eq', '10.0.0.1'],
    ['country', 'eq', 'VN'],
    ['tech', 'eq', 'nginx'],
    ['url', 'eq', 'https://e.com'],
    ['statusCode', 'eq', '200'],
    ['tlsHost', 'eq', 'a.example.com'],
    ['tag', 'eq', 'x'],
    ['project', 'eq', '11111111-1111-4111-8111-111111111111'],
    ['isNew', 'eq', 'true'],
    ['hasServices', 'eq', 'true'],
    ['host', 'contains', 'api'],
    ['host', 'notContains', 'api'],
  ])('counts %s %s as expensive', (field, op, value) => {
    expect(validateAssetFilter(root(...many(FILTER_LIMITS.heavy, field, op, value)))).toBeNull();
    expect(validateAssetFilter(root(...many(FILTER_LIMITS.heavy + 1, field, op, value)))).toMatch(/expensive/);
  });

  it.each([
    ['host', 'eq', 'a.example.com'],
    ['port', 'eq', '80'],
    ['created', 'gte', '2026-01-01'],
  ])('does not count %s %s', (field, op, value) => {
    expect(validateAssetFilter(root(...many(FILTER_LIMITS.conditions, field, op, value)))).toBeNull();
  });
});

describe('legacy params as conditions', () => {
  it('legacyConditions lists one condition per non-empty array, and isNew', () => {
    expect(legacyConditions({ hosts: ['a'], ports: [], techs: ['nginx'], isNew: true })).toEqual([
      { field: 'host', op: 'in', value: ['a'] },
      { field: 'tech', op: 'in', value: ['nginx'] },
      { field: 'isNew', op: 'eq', value: 'true' },
    ]);
    expect(legacyConditions({})).toEqual([]);
  });

  it.each([
    ['ports', ['80', '443']],
    ['ports', []],
    ['statusCodes', ['200']],
    ['ipAddresses', ['10.0.0.1', '2001:db8::1']],
    ['hosts', ['anything goes']],
    ['unknown', ['x']],
  ])('accepts %s %j', (param, value) => {
    expect(validateLegacyParam(param, value)).toBeNull();
  });

  it.each([
    ['ports', ['abc'], 'ports: value "abc" is not a valid port'],
    ['ports', ['70000'], 'ports'],
    ['statusCodes', ['x'], 'statusCodes: value "x" is not a valid statusCode'],
    ['ipAddresses', ['fe80::1%eth0'], 'ipAddresses'],
    ['ipAddresses', ['fe80::1%25eth0'], 'ipAddresses'],
    ['hosts', ['a\u0000b'], 'hosts'],
    ['hosts', ['a'.repeat(256)], 'hosts'],
    ['hosts', Array.from({ length: 51 }, () => 'a'), 'hosts'],
  ])('rejects %s %j', (param, value, message) => {
    expect(validateLegacyParam(param, value)).toContain(message);
  });
});

describe('endOfDayBound', () => {
  it('turns a date into the last instant of that day', () => {
    expect(endOfDayBound('2026-01-31')).toBe('2026-01-31 23:59:59.999');
  });

  it.each(['2026-01-31T10:00:00Z', '2026-01-31T10:00:00', '2026-01-31T10:00:00+07:00', '2026-01-31T10:00:00.5Z'])(
    'leaves the date-time %s as it is (never a malformed "<datetime> 23:59:59.999")',
    (value) => {
      expect(endOfDayBound(value)).toBe(value);
    },
  );
});

describe('title filter', () => {
  const compile = (op: AssetFilterOp, value?: string | string[]) =>
    compileAssetFilter({ logic: 'and', items: [{ field: 'title', op, value }] }, 'af')!;

  it('matches the title of the latest http response exactly', () => {
    const { sql, params } = compile('eq', 'Login');
    expect(sql).toContain('latest_http_response.title = ANY(:af0)');
    expect(params).toEqual({ af0: ['Login'] });
  });

  it('matches a substring with LIKE metacharacters escaped', () => {
    const { sql, params } = compile('contains', '100%');
    expect(sql).toContain('latest_http_response.title ILIKE :af0');
    expect(params).toEqual({ af0: '%100\\%%' });
  });

  it('keeps services without a title when negated', () => {
    expect(compile('notContains', 'x').sql).toContain('NOT COALESCE((latest_http_response.title ILIKE :af0), false)');
  });

  it('treats an empty title as missing', () => {
    expect(compile('missing').sql).toContain("NOT COALESCE((latest_http_response.title <> ''), false)");
  });
});
