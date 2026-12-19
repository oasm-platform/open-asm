import { renderWithProviders, screen } from '@/test/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Marketplace from './marketplace';

const getManyToolsMock = vi.fn();

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceState: () => ({
    state: { selectedWorkspaceId: 'workspace-1' },
  }),
  useWorkspaceSelector: () => ({
    workspaces: [{ id: 'workspace-1', name: 'Workspace 1' }],
    selectedWorkspace: 'workspace-1',
  }),
}));

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({ hasPermission: () => true, isLoading: false }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/services/apis/gen/queries')
  >();
  return {
    ...actual,
    useToolsControllerGetManyTools: (...args: unknown[]) =>
      getManyToolsMock(...args),
    useToolsControllerGetInstalledTools: () => ({
      data: undefined,
      isLoading: false,
    }),
    useToolsControllerGetToolSchema: () => ({
      data: { schema: null, source: null },
    }),
    useToolsControllerInstallTool: () => ({ mutate: vi.fn(), isPending: false }),
    useToolsControllerUninstallTool: () => ({
      mutate: vi.fn(),
      isPending: false,
    }),
  };
});

const tool = (name: string, type: string, preinstalled = false) => ({
  id: `id-${name}`,
  name,
  categories: [{ name: 'vulnerabilities', targetTypes: [] }],
  description: `${name} description`,
  logoUrl: null,
  type,
  isInstalled: true,
  preinstalled,
});

describe('Marketplace built-in tab', () => {
  beforeEach(() => {
    getManyToolsMock.mockReset();
    getManyToolsMock.mockReturnValue({
      data: {
        data: [
          // No tool is built in today; a fixture keeps the BUILT_IN case covered.
          tool('host-probe', 'built_in'),
          tool('screenshot', 'connector', true),
          tool('subfinder', 'connector', true),
          tool('nuclei', 'connector'),
        ],
      },
      isLoading: false,
    });
  });

  // `type=built_in` matches BUILT_IN rows only; a preinstalled connector is
  // "Built-in" by its `preinstalled` flag, so the tab filters on the client.
  it('lists built-in tools and preinstalled connectors only', async () => {
    renderWithProviders(<Marketplace builtInOnly />);

    expect(await screen.findByText('host-probe')).toBeInTheDocument();
    expect(screen.getByText('screenshot')).toBeInTheDocument();
    expect(screen.getByText('subfinder')).toBeInTheDocument();
    expect(screen.queryByText('nuclei')).not.toBeInTheDocument();
    expect(getManyToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: undefined, limit: 100 }),
      expect.anything(),
    );
  });

  it('lists every tool outside the built-in tab', async () => {
    renderWithProviders(<Marketplace />);

    expect(await screen.findByText('nuclei')).toBeInTheDocument();
  });
});
