import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import { ApiKeyTokenReveal } from './api-key-token-reveal';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const TOKEN = 'oasm_AbCdEfGhIjKl_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';

async function renderReveal(onDone = vi.fn()) {
  const result = renderWithProviders(<ApiKeyTokenReveal token={TOKEN} onDone={onDone} />);
  await screen.findByTestId('test-wrapper');
  return { ...result, onDone };
}

describe('ApiKeyTokenReveal', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the token and that it will not be shown again', async () => {
    await renderReveal();
    expect(screen.getByTestId('api-key-token')).toHaveTextContent(TOKEN);
    expect(screen.getByText(/only time the key is shown/)).toBeInTheDocument();
  });

  it('copies the token to the clipboard', async () => {
    const { user } = await renderReveal();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(screen.getByRole('button', { name: 'Copy API key' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TOKEN));
  });

  it('confirms the copy with a green tick and no toast', async () => {
    const { user } = await renderReveal();
    const copy = screen.getByRole('button', { name: 'Copy API key' });
    await user.click(copy);
    await waitFor(() => expect(copy.querySelector('svg.text-green-500')).not.toBeNull());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('tells the caller when the user is done', async () => {
    const { user, onDone } = await renderReveal();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('keeps the token out of the page URL', async () => {
    await renderReveal();
    expect(window.location.href).not.toContain(TOKEN);
  });
});
