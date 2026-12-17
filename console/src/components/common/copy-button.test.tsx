import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import { CopyButton } from './copy-button';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

async function renderButton(props: Partial<React.ComponentProps<typeof CopyButton>> = {}) {
  const result = renderWithProviders(
    <CopyButton value="oasm_secret" aria-label="Copy API key" {...props} />,
  );
  await screen.findByTestId('test-wrapper');
  return result;
}

const button = () => screen.getByRole('button', { name: 'Copy API key' });
const greenTick = () => button().querySelector('svg.text-green-500');
// jsdom has its own execCommand; tests below replace it and must give it back
const originalExecCommand = document.execCommand;

describe('CopyButton', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.execCommand = originalExecCommand;
  });

  it('puts the value on the clipboard', async () => {
    const { user } = await renderButton();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(button());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('oasm_secret'));
  });

  it('turns into a green tick once copied, with no toast', async () => {
    const { user } = await renderButton();
    expect(greenTick()).toBeNull();

    await user.click(button());
    await waitFor(() => expect(greenTick()).not.toBeNull());
    expect(button()).toHaveAttribute('data-copied', 'true');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('still copies over plain http, where there is no Clipboard API', async () => {
    const { user } = await renderButton();
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const execCommand = vi.fn(() => true);
    document.execCommand = execCommand as unknown as typeof document.execCommand;
    try {
      await user.click(button());
      await waitFor(() => expect(greenTick()).not.toBeNull());
      expect(execCommand).toHaveBeenCalledWith('copy');
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
    }
  });

  it('goes back to the copy icon after a moment', async () => {
    const { user } = await renderButton({ resetMs: 60 });
    await user.click(button());
    await waitFor(() => expect(greenTick()).not.toBeNull());
    await waitFor(() => expect(greenTick()).toBeNull());
    expect(button()).toHaveAttribute('data-copied', 'false');
  });

  it('stays quiet when nothing can copy: no tick and no toast', async () => {
    const { user } = await renderButton();
    // The Clipboard API refuses and so does the fallback
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    document.execCommand = vi.fn(() => false) as unknown as typeof document.execCommand;
    await user.click(button());
    await act(async () => {});
    expect(greenTick()).toBeNull();
    expect(button()).toHaveAttribute('data-copied', 'false');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does nothing when it unmounts while the copy is still pending', async () => {
    const { user, unmount } = await renderButton();
    let finish: () => void = () => {};
    vi.spyOn(navigator.clipboard, 'writeText').mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await user.click(button());
    unmount();
    const timersBefore = setTimeoutSpy.mock.calls.length;

    await act(async () => {
      finish();
    });

    expect(setTimeoutSpy.mock.calls.length).toBe(timersBefore);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('shows the copied label next to the tick when it has a text label', async () => {
    const { user } = await renderButton({
      'aria-label': undefined,
      label: 'Copy',
      copiedLabel: 'Copied',
    });
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });
});
