import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import { AgentNetworkSettings } from './agent-network-settings';

const patch = vi.fn();
let query: {
  data?: { httpLogTlsIntercept: boolean };
  isLoading: boolean;
  isError?: boolean;
};
let queryOptions: { query?: { queryKey?: unknown; enabled?: boolean } } | undefined;

let selectedWorkspaceId: string | undefined;

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceState: () => ({ state: { selectedWorkspaceId } }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useWorkspacesControllerGetAgentSettings: (options: typeof queryOptions) => {
    queryOptions = options;
    return { ...query, refetch: vi.fn() };
  },
  useWorkspacesControllerUpdateAgentSettings: () => ({
    mutate: patch,
    isPending: false,
  }),
}));

describe('AgentNetworkSettings', () => {
  beforeEach(() => {
    patch.mockReset();
    selectedWorkspaceId = 'ws-1';
    query = { data: { httpLogTlsIntercept: false }, isLoading: false };
  });

  it('renders a skeleton while loading', async () => {
    query = { isLoading: true };
    renderWithProviders(<AgentNetworkSettings />);
    expect(await screen.findByTestId('agent-network-skeleton')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('renders a skeleton, not the load error, until a workspace is selected', async () => {
    selectedWorkspaceId = undefined;
    query = { isLoading: false };
    renderWithProviders(<AgentNetworkSettings />);
    expect(await screen.findByTestId('agent-network-skeleton')).toBeInTheDocument();
    expect(queryOptions?.query?.enabled).toBe(false);
    expect(screen.queryByText('Could not load the HTTPS interception setting.')).not.toBeInTheDocument();
  });

  it('scopes the query to the selected workspace', async () => {
    renderWithProviders(<AgentNetworkSettings />);
    await screen.findByRole('switch');
    expect(queryOptions?.query?.queryKey).toContain('ws-1');
    expect(queryOptions?.query?.enabled).toBe(true);
  });

  it('locks the switch and says so when the settings fail to load', async () => {
    query = { isLoading: false, isError: true };
    renderWithProviders(<AgentNetworkSettings />);
    expect(await screen.findByRole('switch')).toBeDisabled();
    expect(screen.getByText('Could not load the HTTPS interception setting.')).toBeInTheDocument();
  });

  it('turns interception on through the PATCH mutation', async () => {
    const { user } = renderWithProviders(<AgentNetworkSettings />);
    await user.click(await screen.findByRole('switch'));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        { data: { httpLogTlsIntercept: true } },
        expect.anything(),
      ),
    );
  });

  it('explains what interception stores and what it can not see', async () => {
    renderWithProviders(<AgentNetworkSettings />);
    await screen.findByRole('switch');
    const text = document.body.textContent ?? '';
    expect(text).toContain('CA');
    expect(text).toContain('SSL_CERT_FILE');
    expect(text).toContain('NODE_EXTRA_CA_CERTS');
    expect(text).toMatch(/bodies, including credentials/);
    expect(text).toMatch(/masked/);
    expect(text).toMatch(/come from the proxy/);
  });

  it('names the switch by its label and describes it with the explanation', async () => {
    renderWithProviders(<AgentNetworkSettings />);
    const toggle = await screen.findByRole('switch');
    expect(toggle).toHaveAccessibleName('Decrypt HTTPS from agent commands');
    expect(toggle).toHaveAccessibleDescription(/presents its own CA/);
  });

  // The worker's passthrough set is worker-wide with a 1 h TTL, so the
  // fallback outlives the command that hit it.
  it('says the plain-tunnel fallback lasts about an hour for every command', async () => {
    renderWithProviders(<AgentNetworkSettings />);
    await screen.findByRole('switch');
    const text = document.body.textContent ?? '';
    expect(text).toMatch(/for about an hour after that/);
    expect(text).toMatch(/from any agent command on that worker use the plain tunnel/);
    expect(text).not.toMatch(/same command/);
  });
});
