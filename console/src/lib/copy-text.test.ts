import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './copy-text';

const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

describe('copyText', () => {
  let execCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    execCommand = vi.fn(() => true);
    document.execCommand = execCommand as unknown as typeof document.execCommand;
  });

  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.restoreAllMocks();
  });

  it('uses the Clipboard API where it exists, and nothing else', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    await expect(copyText('secret')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('secret');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('falls back to execCommand when there is no Clipboard API (plain http)', async () => {
    setClipboard(undefined);
    let copiedText = '';
    execCommand.mockImplementation(() => {
      copiedText = (document.activeElement as HTMLTextAreaElement).value;
      return true;
    });
    await expect(copyText('secret')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    // The hidden textarea held the text while copying
    expect(copiedText).toBe('secret');
  });

  it('falls back when the Clipboard API refuses', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
    await expect(copyText('secret')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  it('does not leave the text in the page', async () => {
    setClipboard(undefined);
    await copyText('secret');
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.body.innerHTML).not.toContain('secret');
  });

  it('gives focus back to what had it', async () => {
    setClipboard(undefined);
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    await copyText('secret');
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('says false, and never throws, when nothing can copy', async () => {
    setClipboard(undefined);
    execCommand.mockReturnValue(false);
    await expect(copyText('secret')).resolves.toBe(false);

    execCommand.mockImplementation(() => {
      throw new Error('not allowed');
    });
    await expect(copyText('secret')).resolves.toBe(false);
    expect(document.querySelector('textarea')).toBeNull();

    document.execCommand = undefined as unknown as typeof document.execCommand;
    await expect(copyText('secret')).resolves.toBe(false);
  });
});
