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
  signPasswordConfirmationToken,
  verifyPasswordConfirmationToken,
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

    const failureRetry = await this.failureRetryAfter(userId);
    if (failureRetry !== null) {
      return { status: 'rate_limited', retryAfter: failureRetry };
    }

    if (await this.checkPassword(userId, password)) return { status: 'valid' };

    const failures = await this.recordFailure(userId);
    if (failures !== null && failures > PASSWORD_CONFIRMATION_FAILURE_LIMIT) {
      return {
        status: 'rate_limited',
        retryAfter: PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS,
      };
    }
    return { status: 'invalid' };
  }

  /** Signs a fresh confirmation token for this user and session. */
  issueToken(userId: string, sessionId: string): string {
    return signPasswordConfirmationToken({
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
    const token =
      readCookieValue(cookieHeader, passwordConfirmationCookieName(secure)) ??
      readCookieValue(cookieHeader, passwordConfirmationCookieName(false));
    return verifyPasswordConfirmationToken(token, {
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

  /** Seconds until the user's failed-attempt counter frees up, or null. */
  private async failureRetryAfter(userId: string): Promise<number | null> {
    const key = `${PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX}${userId}`;
    try {
      const results = await this.redis.client
        .multi()
        .get(key)
        .pttl(key)
        .exec();
      const failures = Number(results?.[0]?.[1] ?? 0);
      if (failures < PASSWORD_CONFIRMATION_FAILURE_LIMIT) return null;
      const pttl = Number(results?.[1]?.[1] ?? 0);
      return pttl > 0
        ? Math.ceil(pttl / 1000)
        : PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS;
    } catch (error) {
      this.logger.warn(
        `Password confirmation rate limiter unavailable, allowing request: ${String(error)}`,
      );
      return null;
    }
  }

  /**
   * Counts one wrong password in the per-user window (SET NX + INCR in one
   * MULTI so the key never lives without its TTL). Fail open on Redis errors.
   */
  private async recordFailure(userId: string): Promise<number | null> {
    const key = `${PASSWORD_CONFIRMATION_FAILURE_KEY_PREFIX}${userId}`;
    try {
      const results = await this.redis.client
        .multi()
        .set(
          key,
          0,
          'EX',
          PASSWORD_CONFIRMATION_FAILURE_WINDOW_SECONDS,
          'NX',
        )
        .incr(key)
        .exec();
      const [incrError, failures] = results?.[1] ?? [null, undefined];
      if (incrError || typeof failures !== 'number') return null;
      return failures;
    } catch (error) {
      this.logger.warn(
        `Password confirmation failure counter unavailable: ${String(error)}`,
      );
      return null;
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
