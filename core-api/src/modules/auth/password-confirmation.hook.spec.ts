// better-auth ships ESM that the SWC jest transform does not process; the hook
// only needs APIError at runtime, so stub it.
jest.mock('better-auth/api', () => {
  class APIError extends Error {
    constructor(
      readonly status: string,
      readonly body?: { message?: string; code?: string },
    ) {
      super(body?.message);
    }
  }
  return { APIError };
});

import {
  PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
  PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
} from '@/common/constants/app.constants';
import { ApiErrorCode, Role } from '@/common/enums/enum';
import type { Auth } from 'better-auth/auth';
import { PasswordConfirmationHook } from './password-confirmation.hook';
import type { PasswordConfirmationService } from './password-confirmation.service';

/** Session answer the mocked better-auth instance returns. */
const currentUser = (overrides: Record<string, unknown> = {}) => ({
  user: { id: 'admin-1', role: Role.ADMIN },
  session: { id: 'session-1', userId: 'admin-1', impersonatedBy: null },
  ...overrides,
});

describe('PasswordConfirmationHook', () => {
  let auth: { api: { getSession: jest.Mock } };
  let passwordConfirmation: jest.Mocked<
    Pick<PasswordConfirmationService, 'hasPassword' | 'isConfirmed'>
  >;
  let hook: PasswordConfirmationHook;

  beforeEach(() => {
    auth = { api: { getSession: jest.fn().mockResolvedValue(currentUser()) } };
    passwordConfirmation = {
      hasPassword: jest.fn().mockResolvedValue(true),
      isConfirmed: jest.fn().mockReturnValue(false),
    };
    hook = new PasswordConfirmationHook(
      auth as unknown as Auth,
      passwordConfirmation as unknown as PasswordConfirmationService,
    );
  });

  /** Runs one guarded admin hook with the given context. */
  const context = (headers?: Headers) => ({
    request: new Request('http://localhost/api/auth/admin/create-user'),
    headers: headers ?? new Headers({ cookie: 'session=abc' }),
  });

  it('skips server-side calls and unauthenticated requests', async () => {
    await expect(
      hook.beforeCreateUser({ request: undefined, headers: new Headers() }),
    ).resolves.toBeUndefined();

    auth.api.getSession.mockResolvedValue(null);
    await expect(hook.beforeUpdateUser(context())).resolves.toBeUndefined();
  });

  it('leaves non-admin refusal to the endpoint', async () => {
    auth.api.getSession.mockResolvedValue(
      currentUser({ user: { id: 'user-1', role: Role.USER } }),
    );

    await expect(hook.beforeCreateUser(context())).resolves.toBeUndefined();
  });

  it('skips SSO-only admins without a password', async () => {
    passwordConfirmation.hasPassword.mockResolvedValue(false);

    await expect(hook.beforeCreateUser(context())).resolves.toBeUndefined();
  });

  it('accepts a confirmed admin session', async () => {
    passwordConfirmation.isConfirmed.mockReturnValue(true);

    await expect(hook.beforeCreateUser(context())).resolves.toBeUndefined();
    expect(passwordConfirmation.isConfirmed).toHaveBeenCalledWith(
      'admin-1',
      'session-1',
      'session=abc',
    );
  });

  it('guards comma-separated multi-role admins too', async () => {
    auth.api.getSession.mockResolvedValue(
      currentUser({ user: { id: 'admin-1', role: `${Role.ADMIN},user` } }),
    );

    await expect(hook.beforeSetRole(context())).rejects.toMatchObject({
      status: 'FORBIDDEN',
      body: { code: ApiErrorCode.PASSWORD_CONFIRMATION_REQUIRED },
    });
  });

  it('rejects a missing confirmation with the shared code', async () => {
    await expect(hook.beforeSetRole(context())).rejects.toMatchObject({
      status: 'FORBIDDEN',
      body: {
        message: PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
        code: ApiErrorCode.PASSWORD_CONFIRMATION_REQUIRED,
      },
    });
  });

  it('rejects an impersonated admin session without the prompt code', async () => {
    auth.api.getSession.mockResolvedValue(
      currentUser({
        session: {
          id: 'session-1',
          userId: 'admin-1',
          impersonatedBy: 'admin-2',
        },
      }),
    );

    const error = await hook.beforeSetRole(context()).catch((e: unknown) => e);

    expect(error).toMatchObject({
      status: 'FORBIDDEN',
      body: { message: PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE },
    });
    expect((error as { body?: { code?: string } }).body?.code).toBeUndefined();
  });
});
