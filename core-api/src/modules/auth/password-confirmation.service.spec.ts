import {
  PASSWORD_CONFIRMATION_FAILURE_LIMIT,
  PASSWORD_CONFIRMATION_IP_LIMIT,
} from '@/common/constants/app.constants';
import type { RedisService } from '@/services/redis/redis.service';
import type { Auth } from 'better-auth/auth';
import { PasswordConfirmationService } from './password-confirmation.service';

/** A minimal ioredis multi whose exec resolves the queued replies. */
const multiOf = (responses: [unknown, unknown][]) => {
  const pipeline = {
    get: jest.fn(),
    pttl: jest.fn(),
    set: jest.fn(),
    incr: jest.fn(),
    exec: jest.fn().mockResolvedValue(responses),
  };
  pipeline.get.mockReturnValue(pipeline);
  pipeline.pttl.mockReturnValue(pipeline);
  pipeline.set.mockReturnValue(pipeline);
  pipeline.incr.mockReturnValue(pipeline);
  return pipeline;
};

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
  let redis: { client: { eval: jest.Mock; multi: jest.Mock } };
  let service: PasswordConfirmationService;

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
    redis = {
      client: {
        eval: jest.fn().mockResolvedValue([1, 10_000]),
        multi: jest.fn().mockReturnValue(multiOf([[null, null], [null, 1]])),
      },
    };
    service = new PasswordConfirmationService(
      auth as unknown as Auth,
      redis as unknown as RedisService,
    );
  });

  it('accepts the current password', async () => {
    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({ status: 'valid' });
  });

  it('answers INVALID_PASSWORD on a wrong password and counts the failure', async () => {
    const context = await auth.$context;
    context.password.verify.mockResolvedValue(false);

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'wrong'),
    ).resolves.toEqual({ status: 'invalid' });
    expect(redis.client.multi).toHaveBeenCalled();
  });

  it('answers 429 when the IP budget is exhausted', async () => {
    redis.client.eval.mockResolvedValue([
      PASSWORD_CONFIRMATION_IP_LIMIT + 1,
      5_000,
    ]);

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({ status: 'rate_limited', retryAfter: 5 });
    expect(redis.client.multi).not.toHaveBeenCalled();
  });

  it('answers 429 once the per-user failure window is full', async () => {
    redis.client.multi.mockReturnValue(
      multiOf([[null, String(PASSWORD_CONFIRMATION_FAILURE_LIMIT)], [null, 60_000]]),
    );

    await expect(
      service.verifyForConfirmation(request, 'user-1', 'secret'),
    ).resolves.toEqual({ status: 'rate_limited', retryAfter: 60 });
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
