import { act, render, waitFor } from '@testing-library/react';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  stripSearchParams,
} from '@tanstack/react-router';
import { keepPreviousData } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tableSearch } from '@/lib/table-search';
import AssetProvider, { useAsset, type AssetContextType } from './asset-context';

// The route's search schema (routes/_authed/assets/index.tsx), without the page component.
const legacyParam = z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional();
const table = tableSearch({ sortBy: 'value', sortOrder: 'ASC' }, { tab: 'service' });
const schema = z.object({
  tab: z.string().default('service'),
  ...table.shape,
  where: z.string().optional(),
  expiresFrom: z.string().optional(),
  expiresTo: z.string().optional(),
  ipAddresses: legacyParam,
  ports: legacyParam,
  urls: legacyParam,
  techs: legacyParam,
  hosts: legacyParam,
  statusCodes: legacyParam,
  tlsHosts: legacyParam,
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  isNew: z.union([z.boolean(), z.string()]).optional(),
});

let ctx: AssetContextType | undefined;
let first: AssetContextType | undefined;

async function mount(url: string, props: { targetId?: string; refetchInterval?: number } = {}) {
  const root = createRootRoute();
  function Probe() {
    ctx = useAsset();
    first ??= ctx;
    return null;
  }
  const assets = createRoute({
    getParentRoute: () => root,
    path: '/assets',
    validateSearch: schema,
    search: { middlewares: [stripSearchParams(table.defaults)] },
    component: () => (
      <AssetProvider {...props}>
        <Probe />
      </AssetProvider>
    ),
  });
  const router = createRouter({ routeTree: root.addChildren([assets]), history: createMemoryHistory({ initialEntries: [url] }) });
  await router.load();
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(ctx).toBeDefined());
  return { router, search: () => decodeURIComponent(router.state.location.searchStr) };
}

const get = () => ctx as AssetContextType;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

afterEach(() => {
  ctx = undefined;
  first = undefined;
});

describe('AssetProvider requests', () => {
  it('asks for the first page, sorted by value, with no filter in the default state', async () => {
    const { search } = await mount('/assets');
    expect(get().queryParams).toEqual({
      targetIds: undefined,
      value: undefined,
      limit: 10,
      filter: undefined,
      page: 1,
      sortBy: 'value',
      sortOrder: 'ASC',
    });
    expect(get().queryOptions.query.enabled).toBe(true);
    expect(get().queryOptions.query.refetchInterval).toBe(30_000);
    // a new key (filter, page, a relative date that moved) keeps the rows on screen until the answer comes
    expect(get().queryOptions.query.placeholderData).toBe(keepPreviousData);
    expect(get().tab).toBe('service');
    expect(search()).toBe('');
  });

  it('sends the q conditions as the filter tree and the bare words as value', async () => {
    await mount('/assets?q=host%3Aa.com%20port%3A443%2C8080%20login&page=2');
    const { queryParams } = get();
    expect(JSON.parse(queryParams.filter as string)).toEqual({
      logic: 'and',
      items: [
        { field: 'host', op: 'eq', value: 'a.com' },
        { field: 'port', op: 'in', value: ['443', '8080'] },
      ],
    });
    expect(queryParams.value).toBe('login');
    expect(queryParams.page).toBe(2);
    expect(queryParams).not.toHaveProperty('startDate');
    expect(queryParams).not.toHaveProperty('endDate');
    expect(get().queryOptions.query.queryKey).toContain(queryParams.filter);
    expect(get().queryOptions.query.queryKey).toContain('login');
  });

  it('keeps the target a request param and out of q', async () => {
    const { search } = await mount('/assets?tab=host', { targetId: 'target-1', refetchInterval: 1000 });
    expect(get().queryParams.targetIds).toEqual(['target-1']);
    expect(get().queryParams.filter).toBeUndefined();
    expect(get().filterState.q).toBe('');
    expect(get().queryOptions.query.refetchInterval).toBe(1000);
    expect(search()).toBe('?tab=host');
  });

  it('runs no request while the query does not parse', async () => {
    await mount('/assets?q=nope%3Ax');
    expect(get().filterState.invalid).toBe(true);
    expect(get().queryOptions.query.enabled).toBe(false);
    expect(get().queryParams.filter).toBeUndefined();
  });

  it('sends no text, filter or request while the query is invalid, even with free text around the bad term', async () => {
    await mount('/assets?q=login+port%3A443+nope%3Ax');
    expect(get().filterState.invalid).toBe(true);
    expect(get().queryOptions.query.enabled).toBe(false);
    expect(get().queryParams.value).toBeUndefined();
    expect(get().queryParams.filter).toBeUndefined();
  });

  it('is enabled for a current URL on the first render', async () => {
    await mount('/assets?q=port%3A443');
    expect(first?.queryOptions.query.enabled).toBe(true);
    expect(first?.queryParams.filter).toBeDefined();
  });

  it('puts a created range of an applied q into the tree', async () => {
    await mount('/assets?q=created%3A2026-01-01..2026-01-31%20is%3Anew');
    expect(JSON.parse(get().queryParams.filter as string).items).toEqual([
      { field: 'created', op: 'gte', value: '2026-01-01T00:00:00.000Z' },
      { field: 'created', op: 'lte', value: '2026-01-31T23:59:59.999Z' },
      { field: 'isNew', op: 'eq', value: 'true' },
    ]);
  });
});

describe('AssetProvider fields per tab', () => {
  it('offers the services switch on Hosts, and on other tabs only while the query uses it', async () => {
    await mount('/assets?tab=host');
    expect(get().fields.map((f) => f.key)).toContain('hasServices');
    ctx = undefined;
    await mount('/assets?tab=port');
    expect(get().fields.map((f) => f.key)).not.toContain('hasServices');
    ctx = undefined;
    await mount('/assets?tab=port&q=-is%3Aservices');
    expect(get().filterState.invalid).toBe(false);
    expect(get().fields.map((f) => f.key)).toContain('hasServices');
  });
});

describe('AssetProvider legacy links', () => {
  it('requests nothing for an old URL until its params moved into q, so the first request is the right one', async () => {
    await mount('/assets?tab=port&ports=443');
    expect(first?.filterState.pendingMigration).toBe(true);
    expect(first?.queryOptions.query.enabled).toBe(false);
    await waitFor(() => expect(get().filterState.q).toBe('port:443'));
    expect(get().queryOptions.query.enabled).toBe(true);
    expect(JSON.parse(get().queryParams.filter as string).items).toEqual([{ field: 'port', op: 'eq', value: '443' }]);
  });

  it('requests nothing on the TLS tab until the old date window moved to the expiry params', async () => {
    await mount('/assets?tab=tls&startDate=2026-03-01&endDate=2026-03-31');
    expect(first?.queryOptions.query.enabled).toBe(false);
    await waitFor(() => expect(get().tlsExpiry).toEqual({ startDate: '2026-03-01', endDate: '2026-03-31' }));
    expect(get().queryOptions.query.enabled).toBe(true);
  });

  it('moves old list params, isNew and dates into q and removes them from the URL', async () => {
    const { search, router } = await mount('/assets?tab=port&ports=443&hosts=A.com,b.com&isNew=true&startDate=2026-01-01&endDate=2026-01-31');
    await waitFor(() => expect(search()).toContain('q='));
    for (const key of ['ports', 'hosts', 'isNew', 'startDate', 'endDate']) expect(router.state.location.search).not.toHaveProperty(key);
    expect(get().filterState.q).toBe('host:a.com,b.com port:443 is:new created:2026-01-01..2026-01-31');
    expect(JSON.parse(get().queryParams.filter as string).items).toHaveLength(5); // host, port, isNew, gte, lte
  });

  it('accepts the number the router parses out of ?ports=443', async () => {
    const { router } = await mount('/assets?tab=port&ports=443');
    await waitFor(() => expect(get().filterState.q).toBe('port:443'));
    expect(router.state.location.search).not.toHaveProperty('ports');
  });

  it('moves the old free-text filter and the old where tree', async () => {
    const where = encodeURIComponent(JSON.stringify(JSON.stringify({ logic: 'and', items: [{ field: 'country', op: 'eq', value: 'VN' }] })));
    await mount(`/assets?tab=ip&filter=login&where=${where}`);
    await waitFor(() => expect(get().filterState.q).toBe('country:VN login'));
    expect(get().queryParams.value).toBe('login');
  });

  it('keeps the certificate expiry window of the TLS tab apart from the created filter', async () => {
    const { router } = await mount('/assets?tab=tls&startDate=2026-03-01&endDate=2026-03-31');
    await waitFor(() => expect(router.state.location.search).toMatchObject({ expiresFrom: '2026-03-01', expiresTo: '2026-03-31' }));
    await settle();
    expect(router.state.location.search).not.toHaveProperty('startDate');
    expect(get().filterState.q).toBe('');
    expect(get().tlsExpiry).toEqual({ startDate: '2026-03-01', endDate: '2026-03-31' });
    expect(get().queryParams).not.toHaveProperty('startDate');
  });

  it('does not carry the TLS window to another tab', async () => {
    await mount('/assets?tab=host&expiresFrom=2026-03-01');
    expect(get().tlsExpiry).toBeUndefined();
  });
});

describe('AssetProvider legacy migrations together', () => {
  it('applies the list migration and the TLS expiry move of one old link, neither overwriting the other', async () => {
    const { router } = await mount('/assets?tab=tls&hosts=a.com&startDate=2026-03-01&endDate=2026-03-31');
    await waitFor(() => expect(get().filterState.q).toBe('host:a.com'));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ expiresFrom: '2026-03-01', expiresTo: '2026-03-31' }));
    await settle();
    for (const key of ['hosts', 'startDate', 'endDate']) expect(router.state.location.search).not.toHaveProperty(key);
    expect(router.state.location.search).toMatchObject({ tab: 'tls', q: 'host:a.com' });
    expect(get().tlsExpiry).toEqual({ startDate: '2026-03-01', endDate: '2026-03-31' });
    expect(get().queryOptions.query.enabled).toBe(true);
  });
});
