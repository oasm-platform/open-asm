import { describe, expect, it } from 'vitest';
import { validateRegistry } from '@/components/filter-bar/field-registry';
import { normalizeQuery, parseQuery, serializeQuery } from '@/components/filter-bar/query-language';
import { ASSET_FILTER_FIELDS, assetFilterFieldsFor, usesServicesFilter } from './asset-filter-fields';

const NOW = new Date('2026-12-13T10:00:00.000Z');
const parse = (q: string, fields = ASSET_FILTER_FIELDS) => parseQuery(q, fields, NOW);
const conditions = (q: string) => parse(q).filter?.items ?? [];
const error = (q: string) => parse(q).errors[0]?.message;

describe('ASSET_FILTER_FIELDS', () => {
  it('is a valid registry with the API fields', () => {
    expect(validateRegistry(ASSET_FILTER_FIELDS)).toEqual([]);
    expect(ASSET_FILTER_FIELDS.map((f) => f.key)).toEqual(
      ['host', 'port', 'ip', 'country', 'tech', 'url', 'title', 'statusCode', 'tlsHost', 'tag', 'project', 'created', 'isNew', 'hasServices'],
    );
  });

  it('maps every qualifier to its field and operator', () => {
    expect(conditions('host:Example.com')).toEqual([{ field: 'host', op: 'eq', value: 'example.com' }]);
    expect(conditions('-host:~staging')).toEqual([{ field: 'host', op: 'notContains', value: 'staging' }]);
    expect(conditions('port:80,443')).toEqual([{ field: 'port', op: 'in', value: ['80', '443'] }]);
    expect(conditions('-port:22')).toEqual([{ field: 'port', op: 'neq', value: '22' }]);
    expect(conditions('tech:nginx')).toEqual([{ field: 'tech', op: 'eq', value: 'nginx' }]);
    expect(conditions('technology:~ngi')).toEqual([{ field: 'tech', op: 'contains', value: 'ngi' }]);
    expect(conditions('url:~/admin')).toEqual([{ field: 'url', op: 'contains', value: '/admin' }]);
    expect(conditions('title:~login')).toEqual([{ field: 'title', op: 'contains', value: 'login' }]);
    expect(conditions('-title:~login')).toEqual([{ field: 'title', op: 'notContains', value: 'login' }]);
    expect(conditions('title:"Welcome to nginx!"')).toEqual([{ field: 'title', op: 'eq', value: 'Welcome to nginx!' }]);
    expect(conditions('status-code:200,404')).toEqual([{ field: 'statusCode', op: 'in', value: ['200', '404'] }]);
    expect(conditions('status:500')).toEqual([{ field: 'statusCode', op: 'eq', value: '500' }]);
    expect(conditions('tls-host:~example')).toEqual([{ field: 'tlsHost', op: 'contains', value: 'example' }]);
    expect(conditions('tag:prod')).toEqual([{ field: 'tag', op: 'eq', value: 'prod' }]);
    expect(conditions('project:123e4567-e89b-12d3-a456-426614174000')).toEqual([
      { field: 'project', op: 'eq', value: '123e4567-e89b-12d3-a456-426614174000' },
    ]);
  });

  it('writes a CIDR as inSubnet and a plain address as eq', () => {
    expect(conditions('ip:10.0.0.0/8')).toEqual([{ field: 'ip', op: 'inSubnet', value: ['10.0.0.0/8'] }]);
    expect(conditions('ip:10.0.0.0/8,192.168.0.0/16')).toEqual([{ field: 'ip', op: 'inSubnet', value: ['10.0.0.0/8', '192.168.0.0/16'] }]);
    expect(conditions('ip:1.2.3.4')).toEqual([{ field: 'ip', op: 'eq', value: '1.2.3.4' }]);
    expect(conditions('-ip:2001:db8::1')).toEqual([{ field: 'ip', op: 'neq', value: '2001:db8::1' }]);
    expect(error('ip:10.0.0.0/40')).toMatch(/CIDR/);
    expect(error('ip:1.2.3')).toMatch(/IP/);
    expect(error('ip:fe80::1%eth0')).toMatch(/IP/);
    expect(error('ip:fe80::1%eth0/64')).toMatch(/CIDR/);
    expect(error('-ip:10.0.0.0/8')).toMatch(/negated/);
  });

  it('validates ports, status codes and the upper-case country code', () => {
    expect(error('port:70000')).toMatch(/Port must be/);
    expect(error('port:http')).toMatch(/not a number/);
    expect(error('status-code:20')).toMatch(/3 digits/);
    expect(error('status-code:>=500')).toMatch(/does not support/); // no ranges in the API
    expect(conditions('country:VN,US')).toEqual([{ field: 'country', op: 'in', value: ['VN', 'US'] }]);
    expect(error('country:vn')).toMatch(/country code/);
    expect(error('country:VNM')).toMatch(/country code/);
    expect(error('country:~V')).toBeDefined();
  });

  it('offers is:new, is:services and their negations', () => {
    expect(conditions('is:new')).toEqual([{ field: 'isNew', op: 'eq', value: 'true' }]);
    expect(conditions('-is:new')).toEqual([{ field: 'isNew', op: 'eq', value: 'false' }]);
    expect(conditions('is:services')).toEqual([{ field: 'hasServices', op: 'eq', value: 'true' }]);
    expect(conditions('-is:services')).toEqual([{ field: 'hasServices', op: 'eq', value: 'false' }]);
    expect(conditions('services:false')).toEqual([{ field: 'hasServices', op: 'eq', value: 'false' }]);
    expect(error('new:maybe')).toMatch(/true or false/);
  });

  it('supports has: / no: on the nullable fields only', () => {
    for (const name of ['tag', 'tech', 'url', 'title', 'tls-host', 'ip', 'project', 'country']) {
      const field = ASSET_FILTER_FIELDS.find((f) => f.qualifier === name)!;
      expect(conditions(`has:${name}`)).toEqual([{ field: field.key, op: 'exists', value: '' }]);
      expect(conditions(`no:${name}`)).toEqual([{ field: field.key, op: 'missing', value: '' }]);
      expect(field.operators).toEqual(expect.arrayContaining(['exists', 'missing']));
    }
    for (const name of ['host', 'port', 'status-code', 'created', 'new', 'services']) {
      expect(error(`has:${name}`)).toMatch(/cannot be used with has/);
    }
  });

  it('accepts created as a day, a range, an open range, a comparison and relative dates', () => {
    expect(conditions('created:2026-01-01..2026-01-31')).toEqual([
      { field: 'created', op: 'gte', value: '2026-01-01T00:00:00.000Z' },
      { field: 'created', op: 'lte', value: '2026-01-31T23:59:59.999Z' },
    ]);
    expect(conditions('created:2026-01-01..*')).toEqual([{ field: 'created', op: 'gte', value: '2026-01-01T00:00:00.000Z' }]);
    expect(conditions('created:*..2026-01-31')).toEqual([{ field: 'created', op: 'lte', value: '2026-01-31T23:59:59.999Z' }]);
    expect(conditions('created:>@today-7d')).toEqual([{ field: 'created', op: 'gte', value: '2026-12-07T00:00:00.000Z' }]);
    expect(error('-created:2026-01-01')).toMatch(/negated/);
    expect(error('created:soon')).toBeDefined();
  });

  it('round trips what the legacy links and presets produce', () => {
    for (const q of ['host:a.com,b.com port:443 is:new created:>=2026-01-01', '-is:services no:tag ip:10.0.0.0/8 country:VN']) {
      expect(normalizeQuery(q, ASSET_FILTER_FIELDS, NOW)).toBe(q);
      const parsed = parse(q);
      expect(serializeQuery(parsed.filter, parsed.text, ASSET_FILTER_FIELDS)).toEqual({ ok: true, q });
    }
  });

  it('keeps free text apart from the conditions', () => {
    const parsed = parse('login host:a.com page');
    expect(parsed.text).toBe('login page');
    expect(parsed.filter?.items).toEqual([{ field: 'host', op: 'eq', value: 'a.com' }]);
  });
});

describe('assetFilterFieldsFor', () => {
  const keys = (tab: string, q?: string) => assetFilterFieldsFor(tab, q).map((f) => f.key);
  const withoutServices = ASSET_FILTER_FIELDS.map((f) => f.key).filter((k) => k !== 'hasServices');

  it('offers the services switch on the Hosts tab only', () => {
    expect(keys('host')).toContain('hasServices');
    for (const tab of ['service', 'port', 'ip', 'urls', 'technology', 'status-code', 'tls']) {
      expect(keys(tab)).toEqual(withoutServices);
    }
  });

  it('keeps the switch on any tab while the query uses it, so a tab switch never drops a term', () => {
    for (const q of ['is:services', '-is:services', 'host:a services:false', 'SERVICES:true']) {
      expect(usesServicesFilter(q)).toBe(true);
      expect(keys('service', q)).toContain('hasServices');
    }
    expect(usesServicesFilter('host:services.example.com')).toBe(false);
    expect(keys('service', 'host:services.example.com')).toEqual(withoutServices);
  });

  it('returns stable references (the filter hooks key their caches on them)', () => {
    expect(assetFilterFieldsFor('host')).toBe(assetFilterFieldsFor('host', 'port:80'));
    expect(assetFilterFieldsFor('service')).toBe(assetFilterFieldsFor('port'));
  });
});

describe('ASSET_FILTER_FIELDS: expensive conditions', () => {
  // Hard-coded copy of HEAVY in core-api/src/modules/assets/asset-filter.ts. A change on either side has to touch both.
  const EXPECTED_HEAVY: Record<string, boolean | readonly string[] | undefined> = {
    host: ['contains', 'notContains'],
    port: undefined,
    ip: true,
    country: true,
    tech: true,
    url: true,
    title: ['contains', 'notContains'],
    statusCode: true,
    tlsHost: true,
    tag: true,
    project: true,
    created: undefined,
    isNew: true,
    hasServices: true,
  };

  it('flags exactly the fields the server flags', () => {
    expect(Object.fromEntries(ASSET_FILTER_FIELDS.map((f) => [f.key, f.heavy]))).toStrictEqual(EXPECTED_HEAVY);
  });

  it('rejects a 7th expensive condition and ignores the cheap ones', () => {
    const six = ['tag:a', 'tag:b', 'url:c', 'tech:d', 'country:VN', 'is:new'].join(' ');
    expect(parse(six).errors).toEqual([]);
    const seven = `${six} no:project`;
    expect(parse(seven).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy', start: six.length + 1, end: seven.length })]);
    // port, created and an equality on host are indexed lookups.
    expect(parse(`${six} port:80 created:>=2026-01-01 host:a.com host:b.com`).errors).toEqual([]);
    // host contains is expensive, host eq is not.
    expect(parse(`${six} host:~staging`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
  });
});

describe('usesServicesFilter reads the parsed terms', () => {
  it('sees the switch behind a negation, a group quote or a leading dash', () => {
    for (const q of ['-services:false', 'host:a -is:services', '-IS:Services', 'tag:prod  -services:true', 'is:new,services']) {
      expect(usesServicesFilter(q), q).toBe(true);
    }
  });

  it('keeps the field available on another tab for such a query', () => {
    expect(assetFilterFieldsFor('port', '-services:false').map((f) => f.key)).toContain('hasServices');
    expect(assetFilterFieldsFor('ip', 'tag:prod -is:services').map((f) => f.key)).toContain('hasServices');
  });

  it('does not take free text or other values for the switch', () => {
    for (const q of ['services', '"is:services"', 'host:services.example.com', 'tag:is:services', 'url:"https://a.com/?services:true"', 'is:new']) {
      expect(usesServicesFilter(q), q).toBe(false);
    }
  });
});
