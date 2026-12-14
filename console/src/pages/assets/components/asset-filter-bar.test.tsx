import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  stripSearchParams,
} from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tableSearch } from '@/lib/table-search';
import AssetProvider from '../context/asset-context';
import AssetFilterBar from './asset-filter-bar';

// jsdom has no ResizeObserver; cmdk's list measures itself with one.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const table = tableSearch({ sortBy: 'value', sortOrder: 'ASC' }, { tab: 'service' });
const schema = z.object({
  tab: z.string().default('service'),
  ...table.shape,
  where: z.string().optional(),
  expiresFrom: z.string().optional(),
  expiresTo: z.string().optional(),
});

async function mount(url: string) {
  const root = createRootRoute();
  const assets = createRoute({
    getParentRoute: () => root,
    path: '/assets',
    validateSearch: schema,
    search: { middlewares: [stripSearchParams(table.defaults)] },
    component: () => (
      <AssetProvider>
        <AssetFilterBar />
      </AssetProvider>
    ),
  });
  const router = createRouter({ routeTree: root.addChildren([assets]), history: createMemoryHistory({ initialEntries: [url] }) });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const input = await screen.findByRole('combobox', { name: 'Search and filter' });
  return { router, input, search: () => decodeURIComponent(router.state.location.searchStr.replace(/\+/g, ' ')) };
}

describe('AssetFilterBar', () => {
  it('offers the quick filters of the asset tabs', async () => {
    await mount('/assets');
    for (const label of ['Tag', 'Technology', 'Country', 'Status code', 'Date']) {
      expect(screen.getByRole('button', { name: `Filter by ${label}` })).toBeInTheDocument();
    }
  });

  it('applies a typed query on Enter and writes it to q', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount('/assets?tab=port');
    await user.type(input, 'port:443 is:new{Enter}');
    await waitFor(() => expect(search()).toContain('q=port:443 is:new'));
  });

  it('refuses a qualifier the API does not have and says why', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount('/assets');
    await user.type(input, 'severity:high{Enter}');
    expect(await screen.findByText(/Unknown qualifier "severity"/)).toBeInTheDocument();
    expect(search()).toBe('');
  });

  it('writes a dropdown pick into q', async () => {
    const user = userEvent.setup();
    const { search } = await mount('/assets');
    await user.click(screen.getByRole('button', { name: 'Filter by Date' }));
    await user.click(await screen.findByText('Last 7 days'));
    await waitFor(() => expect(search()).toContain('created:@today-7d..@today'));
  });

  it('lists the services presets on the Hosts tab only', async () => {
    const user = userEvent.setup();
    await mount('/assets?tab=host');
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('is:new')).toBeInTheDocument();
    expect(within(menu).getByText('is:services')).toBeInTheDocument();
    expect(within(menu).getByText('-is:services')).toBeInTheDocument();
  });

  it('has no services preset on the other tabs', async () => {
    const user = userEvent.setup();
    await mount('/assets?tab=port');
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('is:new')).toBeInTheDocument();
    expect(within(menu).queryByText('is:services')).not.toBeInTheDocument();
  });

  it('shows the certificate expiry window on the TLS tab and removes it on request', async () => {
    const user = userEvent.setup();
    const { router } = await mount('/assets?tab=tls&expiresFrom=2026-03-01&expiresTo=2026-03-31');
    expect(screen.getByText('Expires: 2026-03-01 – 2026-03-31')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Remove Expires: 2026-03-01/ }));
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty('expiresFrom'));
    expect(screen.queryByText(/Expires:/)).not.toBeInTheDocument();
  });

  it('shows no expiry window on other tabs', async () => {
    await mount('/assets?tab=host&expiresFrom=2026-03-01');
    expect(screen.queryByText(/Expires:/)).not.toBeInTheDocument();
  });
});
