import { describe, expect, it, vi } from 'vitest';

// The page components are irrelevant to the search schemas; keep the imports light.
vi.mock('@/pages/targets/detail-target', () => ({ default: () => null }));
vi.mock('@/pages/projects/project-detail', () => ({ default: () => null }));

import { Route as TargetRoute } from '@/routes/_authed/targets/$id/$tab';
import { Route as ProjectRoute } from '@/routes/_authed/projects/$id/$tab';

type Search = Record<string, unknown>;
type SearchValidator = { parse: (input: Search) => Search };
type SearchMiddleware = (ctx: { search: Search; next: (search: Search) => Search }) => Search;

interface RouteOptions {
  validateSearch?: unknown;
  search?: { middlewares?: unknown[] };
}
const validatorOf = (route: { options: RouteOptions }) => route.options.validateSearch as SearchValidator;

/** The URL search the route would write for `search` (what the router's stripSearchParams middleware keeps). */
function written(route: { options: RouteOptions }, search: Search): Search {
  const [middleware] = (route.options.search?.middlewares ?? []) as SearchMiddleware[];
  return middleware({ search: { ...search }, next: (s) => s });
}

describe('target detail search params', () => {
  const validate = validatorOf(TargetRoute);

  it('keeps the TLS expiry window so the chip survives a reload on the assets tab', () => {
    expect(validate.parse({ tab: 'tls', expiresFrom: '2026-03-01', expiresTo: '2026-03-31' })).toMatchObject({
      tab: 'tls',
      expiresFrom: '2026-03-01',
      expiresTo: '2026-03-31',
    });
    expect(validate.parse({ expiresTo: '2026-03-31' })).toMatchObject({ expiresTo: '2026-03-31' });
    expect(validate.parse({}).expiresFrom).toBeUndefined();
  });

  it('writes the expiry window to the URL instead of stripping it', () => {
    expect(written(TargetRoute, { expiresFrom: '2026-03-01', expiresTo: '2026-03-31' })).toMatchObject({
      expiresFrom: '2026-03-01',
      expiresTo: '2026-03-31',
    });
  });
});

describe.each([
  ['target detail', TargetRoute],
  ['project detail', ProjectRoute],
])('%s query param', (_name, route) => {
  const validate = validatorOf(route);

  it('leaves q out of the URL when the list default applies, so clearing it cannot bring status:open back', () => {
    // absent q = the list's own default (status:open on the vulnerabilities tab, no filter on the assets tabs)
    expect(written(route, validate.parse({}))).not.toHaveProperty('q');
    // `?q=` is the user's "no filters at all": stripSearchParams must not drop it as a default
    expect(written(route, validate.parse({ q: '' }))).toHaveProperty('q', '');
    expect(written(route, validate.parse({ q: 'status:fixed' }))).toHaveProperty('q', 'status:fixed');
  });

  it('strips the table defaults but keeps a changed page', () => {
    const search = written(route, validate.parse({ page: 3 }));
    expect(search.page).toBe(3);
    expect(search).not.toHaveProperty('pageSize');
    expect(search).not.toHaveProperty('filter');
  });
});
