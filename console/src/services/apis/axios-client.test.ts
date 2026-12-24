import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/test/mocks/node';
import { setGlobalWorkspaceId } from '@/utils/workspaceState';
import {
  PASSWORD_CONFIRMATION_REQUIRED_CODE,
  cancelPasswordConfirmation,
  getPasswordConfirmationSnapshot,
  isPasswordConfirmationCancelled,
  settlePasswordConfirmation,
} from '@/lib/password-confirmation';
import { axiosInstance } from './axios-client';

const confirmationRequired = () =>
  HttpResponse.json(
    {
      statusCode: 403,
      message: 'Password confirmation required',
      code: PASSWORD_CONFIRMATION_REQUIRED_CODE,
    },
    { status: 403 },
  );

describe('axiosInstance workspace scoping', () => {
  afterEach(() => {
    setGlobalWorkspaceId(null);
  });

  it('adds the selected workspace id to the request header', async () => {
    let workspaceHeader: unknown;
    setGlobalWorkspaceId('workspace-1');

    await axiosInstance.get('/api/tools/install', {
      adapter: async (config) => {
        workspaceHeader = config.headers.get('X-Workspace-Id');

        return {
          config,
          data: null,
          headers: {},
          status: 200,
          statusText: 'OK',
        };
      },
    });

    expect(workspaceHeader).toBe('workspace-1');
  });
});

describe('axiosInstance password confirmation', () => {
  afterEach(() => {
    settlePasswordConfirmation(false);
  });

  it('shares one prompt across concurrent requests and retries each once', async () => {
    let calls = 0;
    server.use(
      http.delete('/api/targets/:id', () => {
        calls += 1;
        return calls <= 2
          ? confirmationRequired()
          : HttpResponse.json({ deleted: true });
      }),
    );

    const first = axiosInstance.delete('/api/targets/1');
    await vi.waitFor(() =>
      expect(getPasswordConfirmationSnapshot().open).toBe(true),
    );
    const second = axiosInstance.delete('/api/targets/2');
    await vi.waitFor(() => expect(calls).toBe(2));

    settlePasswordConfirmation(true);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { deleted: true },
      { deleted: true },
    ]);
    expect(calls).toBe(4);
  });

  it('marks a cancelled request quiet and does not retry it', async () => {
    let calls = 0;
    server.use(
      http.delete('/api/targets/:id', () => {
        calls += 1;
        return confirmationRequired();
      }),
    );

    const request = axiosInstance.delete('/api/targets/1');
    await vi.waitFor(() =>
      expect(getPasswordConfirmationSnapshot().open).toBe(true),
    );
    cancelPasswordConfirmation();

    const error = await request.catch((err: unknown) => err);
    expect(isPasswordConfirmationCancelled(error)).toBe(true);
    expect(calls).toBe(1);
  });
});
