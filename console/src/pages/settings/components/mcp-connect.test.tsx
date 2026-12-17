import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import type { CreateApiKeyResponseDto } from '@/services/apis/gen/queries';
import McpConnect from './mcp-connect';

const mutate = vi.fn();
let mutationOptions:
  | { mutation?: { onSuccess?: (created: CreateApiKeyResponseDto) => void } }
  | undefined;
const TOKEN = 'oasm_AbCdEfGhIjKl_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useApiKeysControllerCreate: (options: typeof mutationOptions) => {
    mutationOptions = options;
    return { mutate, reset: vi.fn(), isPending: false };
  },
}));

async function renderMcp() {
  const result = renderWithProviders(<McpConnect />);
  await screen.findByTestId('test-wrapper');
  return result;
}

describe('McpConnect', () => {
  beforeEach(() => {
    mutate.mockReset();
  });

  it('shows the placeholder until a key is created', async () => {
    await renderMcp();
    expect(screen.getAllByText(/<YOUR_API_KEY>/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/x-oasm-api-key/).length).toBeGreaterThan(0);
  });

  it('creates a read-only key and puts the token in the snippet once', async () => {
    mutate.mockImplementation(() =>
      mutationOptions?.mutation?.onSuccess?.({ token: TOKEN } as CreateApiKeyResponseDto),
    );
    const { user } = await renderMcp();

    await user.click(screen.getByRole('button', { name: 'Create a read-only key for MCP' }));

    const [{ data }] = mutate.mock.calls[0];
    expect(data).toMatchObject({ name: 'MCP read-only key', preset: 'read' });
    expect(data).not.toHaveProperty('scopes');
    expect(typeof data.expiresAt).toBe('string');

    // Token shows in the one-time view and in the snippet.
    expect(await screen.findByTestId('api-key-token')).toHaveTextContent(TOKEN);
    // Once in the one-time view, once in the snippet's header value.
    expect(screen.getAllByText(new RegExp(TOKEN))).toHaveLength(2);
    expect(screen.queryByText(/<YOUR_API_KEY>/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText(new RegExp(TOKEN))).not.toBeInTheDocument());
    expect(screen.getAllByText(/<YOUR_API_KEY>/).length).toBeGreaterThan(0);
  });
});
