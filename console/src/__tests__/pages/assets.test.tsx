import { beforeAll, describe, it, expect, vi } from 'vitest';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import Assets from '@/pages/assets/assets';
import { t } from '@/lib/i18n-dictionary';

const mockWorkspaces = [{ id: 'ws-1', name: 'Test Workspace' }];
const mockAssets = [
  {
    id: 'asset-1',
    value: 'https://example.com',
    targetId: 'target-1',
    isPrimary: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    tags: [],
    ipAddresses: ['93.184.216.34'],
    httpResponses: null,
    isEnabled: true,
  },
  {
    id: 'asset-2',
    value: 'https://api.example.com',
    targetId: 'target-1',
    isPrimary: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    tags: [],
    ipAddresses: ['93.184.216.34'],
    httpResponses: null,
    isEnabled: true,
  },
];

// The topology graph needs a canvas; what matters here is that the page does not offer a filter bar above it.
vi.mock('@/pages/assets/components/graph-tab', () => ({ GraphTab: () => <div>graph canvas</div> }));

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceSelector: () => ({
    workspaces: mockWorkspaces,
    selectedWorkspace: 'ws-1',
    isLoading: false,
  }),
  useWorkspaceState: () => ({
    state: { selectedWorkspaceId: 'ws-1' },
  }),
}));

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({
    permissions: ['*'],
    isOwner: true,
    hasPermission: () => true,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/services/apis/gen/queries')
  >();
  return {
    ...actual,
    useAssetsControllerGetAssetsInWorkspace: () => ({
      data: { data: mockAssets, total: mockAssets.length },
      isLoading: false,
      refetch: vi.fn(),
    }),
    useAssetsControllerGetTlsAssets: () => ({
      data: { data: [], total: 0 },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    }),
    useAssetsControllerGetIpAssetsInfinite: () => ({
      data: [],
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetching: false,
    }),
    useAssetsControllerGetPortAssetsInfinite: () => ({
      data: [],
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetching: false,
    }),
    useAssetsControllerGetHostAssetsInfinite: () => ({
      data: [],
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetching: false,
    }),
    useAssetsControllerGetTechnologyAssetsInfinite: () => ({
      data: [],
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetching: false,
    }),
    useAssetsControllerGetStatusCodeAssetsInfinite: () => ({
      data: [],
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetching: false,
    }),
    useAssetsControllerGetTlsAssetsInfinite: () => ({
      data: [],
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetching: false,
    }),
  };
});

// jsdom has no ResizeObserver; cmdk's list measures itself with one.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe('Assets Page', () => {
  it('renders assets table', async () => {
    renderWithProviders(<Assets />);

    await waitFor(() => {
      expect(screen.getByText('Assets')).toBeInTheDocument();
      expect(screen.getByText('https://example.com')).toBeInTheDocument();
      expect(screen.getByText('https://api.example.com')).toBeInTheDocument();
    });
  });

  it('migrates legacy deep links into the filter bar', async () => {
    renderWithProviders(<Assets />, {
      initialEntries: ['/assets?tab=port&ports=443'],
    });

    const input = await screen.findByRole('combobox', { name: 'Search and filter' });
    await waitFor(() => expect(input).toHaveValue('port:443'));
  });

  it('offers no filter bar above the graph, which ignores it', async () => {
    renderWithProviders(<Assets />, {
      initialEntries: ['/assets?tab=graph&q=tag%3Aprod'],
    });

    await screen.findByText('graph canvas');
    expect(screen.queryByRole('combobox', { name: 'Search and filter' })).not.toBeInTheDocument();
  });

  it('keeps the filter bar on the tabs that use it', async () => {
    renderWithProviders(<Assets />, {
      initialEntries: ['/assets?tab=port'],
    });

    expect(await screen.findByRole('combobox', { name: 'Search and filter' })).toBeInTheDocument();
  });

  it('drops the TLS expiry window when the user leaves the TLS tab, and keeps the query', async () => {
    const { router, user } = renderWithProviders(<Assets />, {
      initialEntries: ['/assets?tab=tls&q=tag%3Aprod&expiresFrom=2026-03-01&expiresTo=2026-03-31'],
    });

    await user.click(await screen.findByRole('tab', { name: t('assets.tabs.services') }));

    await waitFor(() => expect(router.state.location.search).toMatchObject({ tab: 'service' }));
    expect(router.state.location.search).toMatchObject({ q: 'tag:prod' });
    expect(router.state.location.search).not.toHaveProperty('expiresFrom');
    expect(router.state.location.search).not.toHaveProperty('expiresTo');
  });
});
