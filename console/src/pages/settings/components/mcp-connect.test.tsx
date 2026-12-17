import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen } from '@/test/utils';
import type { CreateApiKeyResponseDto } from '@/services/apis/gen/queries';
import McpConnect from './mcp-connect';

const TOKEN = 'oasm_AbCdEfGhIjKl_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';

vi.mock('./api-key-sheet', () => ({
  ApiKeySheet: ({ onCreated }: { onCreated?: (created: CreateApiKeyResponseDto) => void }) => (
    <button
      type="button"
      onClick={() =>
        onCreated?.({ token: TOKEN, apiKey: { name: 'k' } } as CreateApiKeyResponseDto)
      }
    >
      submit sheet
    </button>
  ),
}));

describe('McpConnect', () => {
  it('shows the server url and a placeholder config before a key exists', async () => {
    renderWithProviders(<McpConnect />);
    expect(await screen.findByTestId('mcp-server-url')).toHaveTextContent(/\/api\/mcp$/);
    expect(screen.getByTestId('mcp-config')).toHaveTextContent('<YOUR_API_KEY>');
    expect(screen.queryByTestId('mcp-api-key')).not.toBeInTheDocument();
  });

  it('shows a created key in step 2 and the config, and hides it on demand', async () => {
    const { user } = renderWithProviders(<McpConnect />);
    await user.click(await screen.findByRole('button', { name: 'Create API key' }));
    await user.click(screen.getByRole('button', { name: 'submit sheet' }));

    expect(await screen.findByTestId('mcp-api-key')).toHaveTextContent(TOKEN);
    expect(screen.getByTestId('mcp-config')).toHaveTextContent(TOKEN);

    await user.click(screen.getAllByRole('button', { name: 'Hide' })[0]);
    expect(screen.getByTestId('mcp-api-key')).not.toHaveTextContent(TOKEN);
    expect(screen.getByTestId('mcp-config')).not.toHaveTextContent(TOKEN);
  });
});
