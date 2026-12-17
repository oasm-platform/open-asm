import {
  API_KEY_LAST_USED_THROTTLE_MS,
  INVALID_API_KEY_MESSAGE,
} from '@/common/constants/app.constants';
import { AuditActorType, AuditOutcome } from '@/common/enums/enum';
import { UnauthenticatedError } from '@/common/errors/domain.errors';
import type {
  ApiKeyAuthenticator,
  ApiKeyAuthResult,
} from '@/common/interfaces/api-key-principal.interface';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { RedisService } from '@/services/redis/redis.service';
import { AuditService } from '../../audit/audit.service';
import type { ApiKey } from '../domain/api-key.aggregate';
import { ApiKeyToken } from '../domain/api-key-token';
import {
  API_KEY_REPOSITORY,
  type ApiKeyRepository,
} from '../domain/api-key.repository';
import {
  KEY_OWNER_DIRECTORY,
  type KeyOwnerAccount,
  type KeyOwnerDirectory,
} from './key-owner.port';
import {
  MEMBER_PERMISSIONS_READER,
  type MemberPermissionsReader,
} from './member-permissions.port';

/** Compared against when the public id is unknown, so a miss costs as much as a wrong secret. */
const DUMMY_HASH = '0'.repeat(64);
/** One `api_key.auth_failed` audit row per key per window, so a guessing loop cannot flood the log. */
const AUTH_FAILURE_AUDIT_WINDOW_SECONDS = 300;
const AUTH_FAILURE_AUDIT_PREFIX = 'api-key-auth-failed:';

type FailureReason = 'invalid_secret' | 'disabled' | 'expired' | 'owner_banned';

function isBanned(account: KeyOwnerAccount, now: Date): boolean {
  return (
    account.banned &&
    (account.banExpires === null || account.banExpires.getTime() > now.getTime())
  );
}

const invalid = (): UnauthenticatedError =>
  new UnauthenticatedError(INVALID_API_KEY_MESSAGE);

/**
 * Resolves a raw token to the member it acts for. Every failure answers the
 * same `Invalid API key`, in the same shape, whatever the cause, and the
 * audit write for a known key is detached so it cannot be told apart by timing.
 * It does not rate-limit; AuthGuard does (per IP on failures, per key on use).
 */
@Injectable()
export class ApiKeyAuthenticatorService implements ApiKeyAuthenticator {
  private readonly logger = new Logger(ApiKeyAuthenticatorService.name);

  constructor(
    @Inject(API_KEY_REPOSITORY) private readonly repo: ApiKeyRepository,
    @Inject(MEMBER_PERMISSIONS_READER)
    private readonly members: MemberPermissionsReader,
    @Inject(KEY_OWNER_DIRECTORY) private readonly owners: KeyOwnerDirectory,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
  ) {}

  async authenticate(
    rawToken: string,
    now = new Date(),
  ): Promise<ApiKeyAuthResult> {
    const token = ApiKeyToken.parse(rawToken);
    if (!token) throw invalid();

    const apiKey = await this.repo.findByPublicId(token.publicId);
    if (!apiKey) {
      token.matches(DUMMY_HASH);
      throw invalid();
    }
    if (!token.matches(apiKey.secretHash)) {
      return this.reject(apiKey, 'invalid_secret');
    }
    // A disabled key is refused exactly like an expired or unknown one
    const status = apiKey.status(now);
    if (status !== 'active') return this.reject(apiKey, status);

    const account = await this.owners.findAccount(apiKey.ownerUserId);
    if (!account || isBanned(account, now)) {
      return this.reject(apiKey, 'owner_banned');
    }

    return {
      principal: {
        apiKeyId: apiKey.id,
        publicId: apiKey.publicId,
        name: apiKey.name,
        workspaceId: apiKey.workspaceId,
        memberId: apiKey.ownerMemberId,
        userId: apiKey.ownerUserId,
        scopes: apiKey.scopes.toArray(),
      },
      owner: {
        id: account.id,
        email: account.email,
        emailVerified: account.emailVerified,
        name: account.name,
        image: account.image ?? null,
        role: account.role,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      },
    };
  }

  async isActive(apiKeyId: string, now = new Date()): Promise<boolean> {
    const apiKey = await this.repo.findByIdUnscoped(apiKeyId);
    if (!apiKey || !apiKey.isActive(now)) return false;

    const member = await this.members.findMembership(
      apiKey.workspaceId,
      apiKey.ownerUserId,
    );
    // A member who left and rejoined has a new membership row: the old key stays dead
    if (!member || member.memberId !== apiKey.ownerMemberId) return false;

    const account = await this.owners.findAccount(apiKey.ownerUserId);
    return !!account && !isBanned(account, now);
  }

  async touchLastUsed(apiKeyId: string, now = new Date()): Promise<void> {
    const apiKey = await this.repo.findByIdUnscoped(apiKeyId);
    if (!apiKey || !apiKey.shouldTouch(now)) return;
    await this.repo.touchLastUsed(
      apiKey.workspaceId,
      apiKey.id,
      now,
      new Date(now.getTime() - API_KEY_LAST_USED_THROTTLE_MS),
    );
  }

  /** Audits (detached) a failure of a key whose public id exists, then answers like every other failure. */
  private reject(apiKey: ApiKey, reason: FailureReason): never {
    void this.recordFailure(apiKey, reason).catch((error) => {
      this.logger.warn(
        `Failed to audit the failed use of API key ${apiKey.id}: ${String(error)}`,
      );
    });
    throw invalid();
  }

  private async recordFailure(
    apiKey: ApiKey,
    reason: FailureReason,
  ): Promise<void> {
    try {
      const first = await this.redis.client.set(
        `${AUTH_FAILURE_AUDIT_PREFIX}${apiKey.id}`,
        '1',
        'EX',
        AUTH_FAILURE_AUDIT_WINDOW_SECONDS,
        'NX',
      );
      if (first !== 'OK') return;
    } catch {
      // No Redis, no throttle: skip the row rather than risk flooding the log
      this.logger.warn('API key failure audit skipped: throttle unavailable');
      return;
    }
    // Names are keyId/keyPublicId on purpose: the redaction drops any "apiKey*" field
    await this.audit.auditSafely({
      workspaceId: apiKey.workspaceId,
      actorId: apiKey.ownerUserId,
      actorType: AuditActorType.ApiKey,
      actorName: `API key ${apiKey.name}`,
      action: 'api_key.auth_failed',
      resourceType: 'api_key',
      resourceId: apiKey.id,
      outcome: AuditOutcome.Denied,
      metadata: { keyId: apiKey.id, keyPublicId: apiKey.publicId, reason },
    });
  }
}
