import { describe, expect, it, vi } from 'vitest';

// The page components are irrelevant to the search schemas; keep the imports light.
vi.mock('@/pages/assets/assets', () => ({ default: () => null }));
vi.mock('@/pages/vulnerabilities/vulnerabilities', () => ({ default: () => null }));
vi.mock('@/pages/targets/detail-target', () => ({ default: () => null }));
vi.mock('@/pages/projects/project-detail', () => ({ default: () => null }));

import { normalizeQueryParam, normalizeWhereParam } from '@/lib/table-search';
import { Route as AssetsRoute } from '@/routes/_authed/assets/index';
import { Route as ProjectRoute } from '@/routes/_authed/projects/$id/$tab';
import { Route as TargetRoute } from '@/routes/_authed/targets/$id/$tab';
import { Route as VulnerabilitiesRoute } from '@/routes/_authed/vulnerabilities/index';

type Search = Record<string, unknown>;
const validatorOf = (route: { options: { validateSearch?: unknown } }) =>
  route.options.validateSearch as unknown as { parse: (input: Search) => Search };

// What a hand-typed address bar can hand to validateSearch after the router's JSON parse: `?where=[]`, `?q=null`, ...
const MEANINGLESS = [[], {}, null, true, false, 0, 1, [1, 2], [{ a: 1 }]];

describe('normalizeQueryParam', () => {
  it('reads a string, number or boolean as the text it was', () => {
    expect(normalizeQueryParam('severity:high')).toBe('severity:high');
    expect(normalizeQueryParam('')).toBe('');
    expect(normalizeQueryParam(123)).toBe('123');
    expect(normalizeQueryParam(true)).toBe('true');
  });

  it('drops anything else', () => {
    for (const value of [undefined, null, [], {}, ['a'], { a: 1 }]) expect(normalizeQueryParam(value)).toBeUndefined();
  });
});

describe('normalizeWhereParam', () => {
  it('keeps a string and writes a plain object back as JSON', () => {
    expect(normalizeWhereParam('{"logic":"and","items":[]}')).toBe('{"logic":"and","items":[]}');
    expect(normalizeWhereParam({ logic: 'and', items: [] })).toBe('{"logic":"and","items":[]}');
    expect(normalizeWhereParam({})).toBe('{}');
  });

  it('drops anything else', () => {
    for (const value of [undefined, null, [], [1], 1, 0, true, false]) expect(normalizeWhereParam(value)).toBeUndefined();
  });
});

describe.each([
  ['assets', AssetsRoute, ''],
  ['vulnerabilities', VulnerabilitiesRoute, 'status:open'],
  ['target detail', TargetRoute, undefined],
  ['project detail', ProjectRoute, undefined],
])('%s search params tolerate a hand-typed value', (_name, route, defaultQ) => {
  const validate = validatorOf(route);

  it('reads where as a string, or drops it', () => {
    expect(validate.parse({ where: '{"logic":"and","items":[]}' }).where).toBe('{"logic":"and","items":[]}');
    expect(validate.parse({ where: { logic: 'and', items: [] } }).where).toBe('{"logic":"and","items":[]}');
    expect(validate.parse({ where: {} }).where).toBe('{}');
    expect(validate.parse({}).where).toBeUndefined();
    for (const where of MEANINGLESS.filter((v) => typeof v !== 'object' || Array.isArray(v) || v === null)) {
      expect(() => validate.parse({ where }), `where=${JSON.stringify(where)}`).not.toThrow();
      expect(validate.parse({ where }).where).toBeUndefined();
    }
  });

  it('reads q as text, falling back to the route default for what is not text', () => {
    expect(validate.parse({ q: 'host:a' }).q).toBe('host:a');
    expect(validate.parse({ q: '' }).q).toBe('');
    expect(validate.parse({ q: 123 }).q).toBe('123');
    expect(validate.parse({ q: true }).q).toBe('true');
    expect(validate.parse({}).q).toBe(defaultQ);
    for (const q of [[], {}, null, ['a'], { a: 1 }]) {
      expect(() => validate.parse({ q }), `q=${JSON.stringify(q)}`).not.toThrow();
      expect(validate.parse({ q }).q).toBe(defaultQ);
    }
  });
});
