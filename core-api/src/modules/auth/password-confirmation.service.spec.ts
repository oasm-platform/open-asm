import {
  PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX,
  PASSWORD_CONFIRMATION_FAILURE_LIMIT,
  PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS,
  PASSWORD_CONFIRMATION_IP_KEY_PREFIX,
  PASSWORD_CONFIRMATION_IP_LIMIT,
} from '@/common/constants/app.constants';
import type { RedisService } from '@/services/redis/redis.service';
import type { Auth } from 'better-auth/auth';
import { PasswordConfirmationService } from './password-confirmation.service';

const request = {
  socket: { remoteAddress: '203.0.113.5' },
  headers: {},
};

describe('PasswordConfirmationService', () => {
  let auth: {
    $context: Promise<{
      internalAdapter: { findAccounts: jest.Mock };
      password: { verify: jest.Mock };
    }>;
  };
  let evalMock: jest.Mock;
  let redis: { client: { eval: jest.Mock } };
  let service: PasswordConfirmationService;
  let reserveReply: [number, number];

  beforeEach(() => {
    auth = {
      $context: Promise.resolve({
        internalAdapter: {
          findAccounts: jest
            .fn()
            .mockResolvedValue([
              { providerId: 'credential', password: 'hash' },
            ]),
        },
        password: { verify: jest.fn().mockResolvedValue(true) },
      }),
    };
    reserveReply = [1, 10_000];
    evalMock = jest
      .fn()
      .mockImplementation((_script: string, _keys: number, key: string) => {
        if (key.includes(PASSWORD_CONFIRMATION_IP_KEY_PREFIX)) {
          return Promise.resolve([1, 10_000]);
        }
        if (key.startsWith(PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX)) {
          return Promise.resolve(reserveReply);
        }
        return Promise.resolve(1);
      });
    redis = { client: { eval: evalMock } };
    service = new PasswordConfirmationService(
      auth as unknown as Auth,
      redis as unknown as RedisService,
    );
  });

  /** Count of failure-key eval calls, including reserve and optional release. */
  const failureEvalCount = (): number =>
    (evalMock.mock.calls as unknown[][]).filter((call) =>
      String(call[2]).startsWith(PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX),
    ).length;

  it('accepts the current password and releases the reserved attempt', async () => {
    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({ status: 'valid' });
    expect(failureEvalCount()).toBe(2);
  });

  it('answers INVALID_PASSWORD on a wrong password and keeps the reserved slot', async () => {
    const context = await auth.$context;
    context.password.verify.mockResolvedValue(false);

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'wrong'),
    ).resolves.toEqual({ status: 'invalid' });
    expect(failureEvalCount()).toBe(1);
  });

  it('answers 429 when the IP budget is exhausted', async () => {
    evalMock.mockImplementation((_script: string, _keys: number, key: string) => {
      if (key.includes(PASSWORD_CONFIRMATION_IP_KEY_PREFIX)) {
        return Promise.resolve([PASSWORD_CONFIRMATION_IP_LIMIT + 1, 5_000]);
      }
      return Promise.resolve([1, 10_000]);
    });

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({ status: 'rate_limited', retryAfter: 5 });
    expect(failureEvalCount()).toBe(0);
  });

  it('answers 429 once the per-user failure window is full', async () => {
    reserveReply = [PASSWORD_CONFIRMATION_FAILURE_LIMIT + 1, 60_000];

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({ status: 'rate_limited', retryAfter: 60 });
    const context = await auth.$context;
    expect(context.password.verify).not.toHaveBeenCalled();
  });

  it('blocks when Redis fails while reserving a failure attempt', async () => {
    evalMock.mockImplementation((_script: string, _keys: number, key: string) => {
      if (key.includes(PASSWORD_CONFIRMATION_IP_KEY_PREFIX)) {
        return Promise.resolve([1, 10_000]);
      }
      return Promise.reject(new Error('redis down'));
    });

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({
      status: 'rate_limited',
      retryAfter: PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS,
    });
  });

  it('treats an account without a credential password as having no password', async () => {
    const context = await auth.$context;
    context.internalAdapter.findAccounts.mockResolvedValue([
      { providerId: 'github', password: null },
    ]);

    await expect(service.hasPassword('sso-user')).resolves.toBe(false);
    await expect(
      service.verifyForConfirmation(request, 'sso-user', 'secret'),
    ).resolves.toEqual({ status: 'invalid' });
  });
});
