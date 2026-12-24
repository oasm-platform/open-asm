import { requestClientIp } from '@/common/config/trusted-proxies';
import {
  PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX,
  PASSWORD_CONFIRMATION_FAILURE_LIMIT,
  PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS,
  PASSWORD_CONFIRMATION_IP_KEY_PREFIX,
  PASSWORD_CONFIRMATION_IP_LIMIT,
  PASSWORD_CONFIRMATION_IP_WINDOW_SECONDS,
  PASSWORD_CONFIRMATION_TTL_SECONDS,
  AUTH_INSTANCE_KEY,
} from '@/common/constants/app.constants';
import { clientIpBucket } from '@/common/utils/client-ip-bucket.util';
import {
  isPasswordConfirmationSecure,
  passwordConfirmationCookieName,
  passwordConfirmationCookieOptions,
  readCookieValue,
  buildConfirmationCookieValue,
  matchesConfirmationCookieValue,
} from '@/common/utils/password-confirmation-cookie.util';
import { RedisService } from '@/services/redis/redis.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Auth, BetterAuthRateLimitStorage } from 'better-auth';
import type { IncomingMessage } from 'node:http';
import { resolveSigningSecret } from './auth-env';
import { createRateLimitStorage } from './rate-limit-storage';

/** Outcome of checking a submitted password for a confirmation. */
export type PasswordConfirmationResult =
  | { status: 'valid' }
  | { status: 'invalid' }
  | { status: 'rate_limited'; retryAfter: number };

// Atomically reserves one attempt slot in the per-user failure window so
// concurrent guesses cannot all pass the limit before any failure is counted.
const RESERVE_FAILURE_ATTEMPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}
`;

// Returns a reserved slot after the correct password proved the attempt valid.
const RELEASE_FAILURE_ATTEMPT = `
local count = redis.call('DECR', KEYS[1])
if count <= 0 then redis.call('DEL', KEYS[1]) end
return count
`;

/**
 * Password re-confirmation for sensitive actions (issue #1001): verifies the
 * current password, enforces the shared IP/user rate limits in Redis, and
 * signs/reads the short-lived cookie bound to the current user and session.
 */
@Injectable()
export class PasswordConfirmationService {
  private readonly logger = new Logger(PasswordConfirmationService.name);
  private readonly ipLimiter: BetterAuthRateLimitStorage;

  constructor(
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
    @Inject(RedisService)
    private readonly redis: RedisService,
  ) {
    // Reuse better-auth's atomic Redis limiter for the per-IP request budget.
    this.ipLimiter = createRateLimitStorage(
      this.redis.client,
      PASSWORD_CONFIRMATION_IP_WINDOW_SECONDS,
    );
  }

  /** Whether this user has a credential (password) account to confirm with. */
  async hasPassword(userId: string): Promise<boolean> {
    return (await this.findPasswordHash(userId)) !== undefined;
  }

  /**
   * Checks the submitted password, counting failures per user and requests
   * per client IP bucket. Both limits are shared across replicas via Redis.
   */
  async verifyForConfirmation(
    req: Pick<IncomingMessage, 'socket' | 'headers'>,
    userId: string,
    password: string,
  ): Promise<PasswordConfirmationResult> {
    const ipRetry = await this.consumeIpLimit(req);
    if (ipRetry !== null) return { status: 'rate_limited', retryAfter: ipRetry };

    const failureRetry = await this.reserveFailureAttempt(userId);
    if (failureRetry !== null) {
      return { status: 'rate_limited', retryAfter: failureRetry };
    }

    if (await this.checkPassword(userId, password)) {
      await this.releaseFailureAttempt(userId);
      return { status: 'valid' };
    }
    return { status: 'invalid' };
  }

  /** Fresh confirmation cookie value bound to this user and session. */
  cookieValue(userId: string, sessionId: string): string {
    return buildConfirmationCookieValue({
      secret: resolveSigningSecret(),
      userId,
      sessionId,
      expiresAtMs: Date.now() + PASSWORD_CONFIRMATION_TTL_SECONDS * 1000,
    });
  }

  /** Whether the request carries a valid, unexpired cookie for this user/session. */
  isConfirmed(
    userId: string,
    sessionId: string,
    cookieHeader: string | string[] | undefined,
  ): boolean {
    const secure = isPasswordConfirmationSecure();
    const value =
      readCookieValue(cookieHeader, passwordConfirmationCookieName(secure)) ??
      readCookieValue(cookieHeader, passwordConfirmationCookieName(false));
    return matchesConfirmationCookieValue(value, {
      secret: resolveSigningSecret(),
      userId,
      sessionId,
    });
  }

  /** Cookie name and attributes for the current deployment scheme. */
  cookieConfig() {
    const secure = isPasswordConfirmationSecure();
    return {
      name: passwordConfirmationCookieName(secure),
      options: passwordConfirmationCookieOptions(secure),
    };
  }

  /**
   * Counts one request against the client IP bucket (3 per 10 s). Returns the
   * seconds to wait when over the limit, null when allowed or when the IP
   * cannot be resolved (same fail-open rule as AuthGuard).
   */
  private async consumeIpLimit(
    req: Pick<IncomingMessage, 'socket' | 'headers'>,
  ): Promise<number | null> {
    const bucket = clientIpBucket(requestClientIp(req));
    if (!bucket) {
      this.logger.warn(
        'Cannot resolve the client IP of a password confirmation request, per-IP rate limit skipped. Check TRUSTED_PROXIES.',
      );
      return null;
    }
    const consume = this.ipLimiter.consume;
    if (!consume) return null;
    const result = await consume.call(
      this.ipLimiter,
      `${PASSWORD_CONFIRMATION_IP_KEY_PREFIX}${bucket}`,
      {
        window: PASSWORD_CONFIRMATION_IP_WINDOW_SECONDS,
        max: PASSWORD_CONFIRMATION_IP_LIMIT,
      },
    );
    return result.allowed ? null : (result.retryAfter ?? 1);
  }

  /**
   * Atomically reserves one attempt in the per-user failure window. Returns
   * the seconds to wait once the limit is reached, or null when allowed. Fails
   * closed on Redis errors so an outage cannot disable brute-force protection.
   */
  private async reserveFailureAttempt(userId: string): Promise<number | null> {
    const key = `${PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX}${userId}`;
    try {
      const [attempts, pttl] = (await this.redis.client.eval(
        RESERVE_FAILURE_ATTEMPT,
        1,
        key,
        PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS * 1000,
      )) as [number, number];
      if (attempts <= PASSWORD_CONFIRMATION_FAILURE_LIMIT) return null;
      return pttl > 0
        ? Math.ceil(pttl / 1000)
        : PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS;
    } catch (error) {
      this.logger.warn(
        `Password confirmation rate limiter unavailable, blocking request: ${String(error)}`,
      );
      return PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS;
    }
  }

  /** Gives back the reserved attempt after a correct password. */
  private async releaseFailureAttempt(userId: string): Promise<void> {
    const key = `${PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX}${userId}`;
    try {
      await this.redis.client.eval(RELEASE_FAILURE_ATTEMPT, 1, key);
    } catch (error) {
      this.logger.warn(
        `Password confirmation failure counter release failed: ${String(error)}`,
      );
    }
  }

  /** True only when the user has a password and it matches the hash. */
  private async checkPassword(
    userId: string,
    password: string,
  ): Promise<boolean> {
    const hash = await this.findPasswordHash(userId);
    if (!hash) return false;
    const context = await this.auth.$context;
    return context.password.verify({ hash, password });
  }

  /** The stored better-auth hash of the user's credential account, if any. */
  private async findPasswordHash(userId: string): Promise<string | undefined> {
    const context = await this.auth.$context;
    const accounts = await context.internalAdapter.findAccounts(userId);
    return (
      accounts.find(
        (account) => account.providerId === 'credential' && account.password,
      )?.password ?? undefined
    );
  }
}
