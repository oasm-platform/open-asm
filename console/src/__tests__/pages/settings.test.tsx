import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import Settings, { settingsTabs } from '@/pages/settings/settings';
import { usePermission } from '@/hooks/usePermission';
import { useParams } from '@tanstack/react-router';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual('@tanstack/react-router');
  return {
    ...actual,
    useParams: vi.fn(() => ({ tab: 'general' })),
  };
});

vi.mock('@/utils/authClient', () => ({
  useSession: vi.fn(() => ({
    data: { user: { id: 'user-1', role: 'admin' } },
  })),
}));

vi.mock('@/hooks/usePermission', () => ({
  usePermission: vi.fn(() => ({
    permissions: ['*'],
    isOwner: true,
    hasPermission: () => true,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  })),
}));

vi.mock('@/pages/settings/components/workspace-settings', () => ({
  default: () => <div data-testid="workspace-settings">WorkspaceSettings</div>,
}));

vi.mock('@/pages/settings/components/api-keys-settings', () => ({
  default: () => <div data-testid="api-keys-settings">ApiKeysSettings</div>,
}));

vi.mock('@/pages/settings/components/preferences', () => ({
  default: () => <div data-testid="preferences">Preferences</div>,
}));

vi.mock('@/pages/settings/components/security-settings', () => ({
  default: () => <div data-testid="security-settings">SecuritySettings</div>,
}));

describe('Settings Page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders settings page', async () => {
    renderWithProviders(<Settings />, {
      initialEntries: ['/settings/general'],
    });

    await waitFor(() => {
      expect(screen.getByText('Workspace settings')).toBeInTheDocument();
      expect(screen.getByTestId('workspace-settings')).toBeInTheDocument();
    });
  });

  it('switches between tabs', async () => {
    vi.mocked(useParams).mockReturnValue({ tab: 'apikeys' });

    renderWithProviders(<Settings />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'API keys' })).toBeInTheDocument();
      expect(screen.getByTestId('api-keys-settings')).toBeInTheDocument();
    });
  });

  it('gates the API keys and MCP tabs on apikey.write', () => {
    expect(settingsTabs.find((tab) => tab.id === 'apikeys')?.permission).toBe('apikey.write');
    expect(settingsTabs.find((tab) => tab.id === 'mcp')?.permission).toBe('apikey.write');
  });

  it('hides the API keys tab from a member without apikey.write', async () => {
    vi.mocked(useParams).mockReturnValue({ tab: 'apikeys' });
    const everything = vi.mocked(usePermission).getMockImplementation();
    // The retired workspace.apikey key no longer opens the tab.
    vi.mocked(usePermission).mockImplementation(
      () =>
        ({
          permissions: ['workspace.apikey'],
          isOwner: false,
          hasPermission: (key: string) => key === 'workspace.apikey',
          isLoading: false,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
        }) as unknown as ReturnType<typeof usePermission>,
    );

    try {
      renderWithProviders(<Settings />);
      await waitFor(() => {
        expect(screen.getByTestId('preferences')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('api-keys-settings')).not.toBeInTheDocument();
    } finally {
      if (everything) vi.mocked(usePermission).mockImplementation(everything);
    }
  });

  it('shows preferences tab content', async () => {
    vi.mocked(useParams).mockReturnValue({ tab: 'preferences' });

    renderWithProviders(<Settings />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Preferences' })).toBeInTheDocument();
      expect(screen.getByTestId('preferences')).toBeInTheDocument();
    });
  });

  it('filters tabs based on user role', async () => {
    vi.mocked(useParams).mockReturnValue({ tab: 'general' });
    const { useSession } = await import('@/utils/authClient');
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: 'user-1', role: 'user' } },
    } as ReturnType<typeof useSession>);

    renderWithProviders(<Settings />);

    await waitFor(() => {
      expect(screen.getByText('Workspace settings')).toBeInTheDocument();
    });
  });
});
