import {
  PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
  PASSWORD_CONFIRMATION_TTL_SECONDS,
} from '@/common/constants/app.constants';
import { ApiErrorCode } from '@/common/enums/enum';
import { PasswordConfirmationGuard } from '@/common/guards/password-confirmation.guard';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import {
  isPasswordConfirmationSecure,
  passwordConfirmationCookieName,
  readCookieValue,
  signPasswordConfirmationToken,
  verifyPasswordConfirmationToken,
} from '@/common/utils/password-confirmation-cookie.util';
import type { ExecutionContext } from '@nestjs/common';
import { PasswordConfirmationController } from './password-confirmation.controller';
import type { PasswordConfirmationService } from './password-confirmation.service';

const SECRET = 'test-secret-for-password-confirmation';

/** Minimal execution context exposing one request. */
const contextOf = (request: RequestWithMetadata) =>
  ({
    switchToHttp: () => ({ getRequest: () => request }),
  }) as ExecutionContext;

/** Minimal signed-in request with optional overrides. */
const requestOf = (
  overrides: Partial<RequestWithMetadata> = {},
): RequestWithMetadata =>
  ({
    headers: {},
    session: {
      id: 'session-1',
      userId: 'user-1',
      token: 't',
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    ...overrides,
  }) as RequestWithMetadata;

describe('password confirmation cookie util', () => {
  const params = {
    secret: SECRET,
    userId: 'user-1',
    sessionId: 'session-1',
  };

  it('verifies its own unexpired token bound to user and session', () => {
    const token = signPasswordConfirmationToken({
      ...params,
      expiresAtMs: 2_000,
    });
    expect(
      verifyPasswordConfirmationToken(token, { ...params, nowMs: 1_000 }),
    ).toBe(true);
  });

  it.each([
    ['expired', { nowMs: 2_000 }],
    ['other user', { userId: 'user-2' }],
    ['other session', { sessionId: 'session-2' }],
    ['other secret', { secret: 'other-secret' }],
  ])('rejects a token that is %s', (_, override) => {
    const token = signPasswordConfirmationToken({
      ...params,
      expiresAtMs: 2_000,
    });
    expect(
      verifyPasswordConfirmationToken(token, {
        ...params,
        nowMs: 1_000,
        ...override,
      }),
    ).toBe(false);
  });

  it('rejects a tampered token', () => {
    const token = signPasswordConfirmationToken({
      ...params,
      expiresAtMs: 2_000,
    });
    expect(
      verifyPasswordConfirmationToken(`${token.slice(0, -1)}x`, {
        ...params,
        nowMs: 1_000,
      }),
    ).toBe(false);
  });

  it('reads a named cookie from a Cookie header', () => {
    expect(
      readCookieValue('a=1; password_confirmation=v1.2.sig; b=2', 'password_confirmation'),
    ).toBe('v1.2.sig');
    expect(readCookieValue(undefined, 'password_confirmation')).toBeUndefined();
  });

  it('uses the secure name and attributes only for https or production', () => {
    expect(isPasswordConfirmationSecure({ BASE_URL: 'https://oasm.test' })).toBe(true);
    expect(isPasswordConfirmationSecure({ BASE_URL: 'http://localhost:5173' })).toBe(false);
    expect(isPasswordConfirmationSecure({ NODE_ENV: 'production' })).toBe(true);
    expect(isPasswordConfirmationSecure({ NODE_ENV: 'development' })).toBe(false);
    expect(passwordConfirmationCookieName(true)).toBe('__Secure-password_confirmation');
    expect(passwordConfirmationCookieName(false)).toBe('password_confirmation');
  });

  it('keeps the confirmation cookie short-lived', () => {
    expect(PASSWORD_CONFIRMATION_TTL_SECONDS).toBe(15 * 60);
  });
});

describe('PasswordConfirmationGuard', () => {
  let service: jest.Mocked<
    Pick<PasswordConfirmationService, 'hasPassword' | 'isConfirmed'>
  >;
  let guard: PasswordConfirmationGuard;

  beforeEach(() => {
    service = {
      hasPassword: jest.fn().mockResolvedValue(true),
      isConfirmed: jest.fn().mockReturnValue(false),
    };
    guard = new PasswordConfirmationGuard(
      service as unknown as PasswordConfirmationService,
    );
  });

  it('skips API key requests and SSO-only users', async () => {
    await expect(
      guard.canActivate(
        contextOf(
          requestOf({
            apiKey: { id: 'key-1' } as RequestWithMetadata['apiKey'],
          }),
        ),
      ),
    ).resolves.toBe(true);

    service.hasPassword.mockResolvedValue(false);
    await expect(
      guard.canActivate(contextOf(requestOf())),
    ).resolves.toBe(true);
  });

  it('rejects an impersonated session without the prompt code', async () => {
    const request = requestOf();
    request.session.impersonatedBy = 'admin-1';

    await expect(guard.canActivate(contextOf(request))).rejects.toMatchObject({
      status: 403,
      response: {
        statusCode: 403,
        message: expect.not.stringMatching(/required/i),
      },
    });
    expect(
      (await guard.canActivate(contextOf(request)).catch((e: { getResponse: () => { code?: string } }) => e.getResponse())).code,
    ).toBeUndefined();
  });

  it('accepts a confirmed request and rejects one without a cookie', async () => {
    await expect(guard.canActivate(contextOf(requestOf()))).rejects.toMatchObject({
      response: {
        statusCode: 403,
        message: PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
        code: ApiErrorCode.PASSWORD_CONFIRMATION_REQUIRED,
      },
    });

    service.isConfirmed.mockReturnValue(true);
    await expect(guard.canActivate(contextOf(requestOf()))).resolves.toBe(true);
    expect(service.isConfirmed).toHaveBeenCalledWith(
      'user-1',
      'session-1',
      undefined,
    );
  });
});

describe('PasswordConfirmationController', () => {
  it('sets the signed httpOnly cookie on success', async () => {
    const service = {
      verifyForConfirmation: jest.fn().mockResolvedValue({ status: 'valid' }),
      cookieConfig: jest.fn().mockReturnValue({
        name: 'password_confirmation',
        options: { httpOnly: true, maxAge: 900_000 },
      }),
      issueToken: jest.fn().mockReturnValue('v1.token'),
    };
    const controller = new PasswordConfirmationController(
      service as unknown as PasswordConfirmationService,
    );
    const request = requestOf();
    const res = { cookie: jest.fn(), setHeader: jest.fn() };

    await expect(
      controller.confirm(
        { password: 'secret' },
        request,
        res as never,
      ),
    ).resolves.toEqual({ message: 'Password confirmed' });
    expect(res.cookie).toHaveBeenCalledWith(
      'password_confirmation',
      'v1.token',
      { httpOnly: true, maxAge: 900_000 },
    );
  });

  it('answers INVALID_PASSWORD without setting a cookie', async () => {
    const service = {
      verifyForConfirmation: jest.fn().mockResolvedValue({ status: 'invalid' }),
      cookieConfig: jest.fn(),
      issueToken: jest.fn(),
    };
    const controller = new PasswordConfirmationController(
      service as unknown as PasswordConfirmationService,
    );
    const res = { cookie: jest.fn(), setHeader: jest.fn() };

    await expect(
      controller.confirm({ password: 'wrong' }, requestOf(), res as never),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: ApiErrorCode.INVALID_PASSWORD },
    });
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('answers 429 with Retry-After when rate limited', async () => {
    const service = {
      verifyForConfirmation: jest
        .fn()
        .mockResolvedValue({ status: 'rate_limited', retryAfter: 42 }),
      cookieConfig: jest.fn(),
      issueToken: jest.fn(),
    };
    const controller = new PasswordConfirmationController(
      service as unknown as PasswordConfirmationService,
    );
    const res = { cookie: jest.fn(), setHeader: jest.fn() };

    await expect(
      controller.confirm({ password: 'secret' }, requestOf(), res as never),
    ).rejects.toMatchObject({ status: 429 });
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '42');
    expect(res.cookie).not.toHaveBeenCalled();
  });
});
