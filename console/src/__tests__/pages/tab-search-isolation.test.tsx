import { createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { describe, expect, it, vi } from 'vitest';

// The page components are irrelevant to the search schemas; keep the imports light.
vi.mock('@/pages/targets/detail-target', () => ({ default: () => null }));
vi.mock('@/pages/projects/project-detail', () => ({ default: () => null }));

import { legacyVulnerabilitySearch } from '@/pages/vulnerabilities/vulnerability-query';
import { Route as ProjectRoute } from '@/routes/_authed/projects/$id/$tab';
import { Route as TargetRoute } from '@/routes/_authed/targets/$id/$tab';

type FileRoute = typeof ProjectRoute | typeof TargetRoute;

/** The real search schema and middleware of the route, mounted at its path in a memory router. */
async function mount(route: FileRoute, base: '/projects' | '/targets', initial: string) {
  const root = createRootRoute();
  const tab = createRoute({
    getParentRoute: () => root,
    path: `${base}/$id/$tab`,
    validateSearch: route.options.validateSearch,
    search: route.options.search,
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([tab]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
  await router.load();
  const go = (tabName: string, search?: Record<string, unknown>) =>
    router.navigate({
      to: `${base}/$id/$tab`,
      params: { id: '1', tab: tabName },
      ...(search === undefined ? {} : { search }),
    } as never);
  return { router, go };
}

const FILTERED = '?q=host%3Aa.com&where=%7B%7D&status=failed&severity=high&workflow=wf-1&page=3';

describe.each([
  ['project detail', ProjectRoute, '/projects'],
  ['target detail', TargetRoute, '/targets'],
] as const)('%s tab switch', (_name, route, base) => {
  it('starts the next tab with an empty search (goTab passes search: {}), so no filter leaks across tabs', async () => {
    const { router, go } = await mount(route, base, `${base}/1/runs${FILTERED}`);
    expect(router.state.location.searchStr).toContain('status=failed');

    await go('vulnerabilities', {});

    expect(router.state.location.searchStr).toBe('');
    expect(router.state.location.pathname).toBe(`${base}/1/vulnerabilities`);
  });

  it('also starts empty when a navigation names no search at all', async () => {
    const { router, go } = await mount(route, base, `${base}/1/runs${FILTERED}`);
    await go('assets');
    expect(router.state.location.searchStr).toBe('');
  });
});

describe('the vulnerability legacy adapter', () => {
  it('turns a status that is not a finding status into the default, never into a filter on it', () => {
    // A run status ("failed") on the URL of another tab must not become a vulnerability filter if it ever arrives here.
    expect(legacyVulnerabilitySearch({ status: 'failed' })).toEqual({ q: 'status:open', remove: ['status'] });
    expect(legacyVulnerabilitySearch({ workflow: 'wf-1', run: 'r-1' })).toBeUndefined();
  });
});
