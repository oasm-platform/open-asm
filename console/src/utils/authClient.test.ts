import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/test/mocks/node';
import {
  PASSWORD_CONFIRMATION_REQUIRED_CODE,
  cancelPasswordConfirmation,
  getPasswordConfirmationSnapshot,
  settlePasswordConfirmation,
} from '@/lib/password-confirmation';
import { authClient } from './authClient';

const confirmationRequired = () =>
  HttpResponse.json(
    {
      message: 'Password confirmation required',
      code: PASSWORD_CONFIRMATION_REQUIRED_CODE,
    },
    { status: 403 },
  );

describe('authClient password confirmation', () => {
  afterEach(() => {
    settlePasswordConfirmation(false);
  });

  it('prompts once and retries the admin call after confirmation', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/admin/set-role', () => {
        calls += 1;
        return calls === 1
          ? confirmationRequired()
          : HttpResponse.json({ user: { id: 'user-1', role: 'admin' } });
      }),
    );

    const pending = authClient.admin.setRole({
      userId: 'user-1',
      role: 'admin',
    });
    await vi.waitFor(() =>
      expect(getPasswordConfirmationSnapshot().open).toBe(true),
    );
    settlePasswordConfirmation(true);

    const result = await pending;
    expect(result.error).toBeNull();
    expect(calls).toBe(2);
  });

  it('returns the original 403 on cancel without retrying', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/admin/set-role', () => {
        calls += 1;
        return confirmationRequired();
      }),
    );

    const pending = authClient.admin.setRole({
      userId: 'user-1',
      role: 'admin',
    });
    await vi.waitFor(() =>
      expect(getPasswordConfirmationSnapshot().open).toBe(true),
    );
    cancelPasswordConfirmation();

    const result = await pending;
    expect(result.error?.message).toBe('Password confirmation required');
    expect(calls).toBe(1);
  });
});
