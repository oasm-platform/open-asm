import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPasswordConfirmation,
  getPasswordConfirmationSnapshot,
  isPasswordConfirmationCancelled,
  markPasswordConfirmationCancelled,
  requestPasswordConfirmation,
  settlePasswordConfirmation,
} from './password-confirmation';

afterEach(() => {
  settlePasswordConfirmation(false);
  vi.useRealTimers();
});

describe('password confirmation prompt store', () => {
  it('shares one open prompt across concurrent requests', async () => {
    const first = requestPasswordConfirmation();
    const second = requestPasswordConfirmation();
    expect(first).toBe(second);
    expect(getPasswordConfirmationSnapshot()).toEqual({ open: true });

    settlePasswordConfirmation(true);
    await expect(first).resolves.toBe(true);
    expect(getPasswordConfirmationSnapshot()).toEqual({ open: false });
  });

  it('resolves awaiting requests false on cancel and marks the error quiet', async () => {
    const pending = requestPasswordConfirmation();
    cancelPasswordConfirmation();
    await expect(pending).resolves.toBe(false);

    const error = markPasswordConfirmationCancelled(new Error('cancelled'));
    expect(isPasswordConfirmationCancelled(error)).toBe(true);
    expect(isPasswordConfirmationCancelled(new Error('other'))).toBe(false);
  });
});
