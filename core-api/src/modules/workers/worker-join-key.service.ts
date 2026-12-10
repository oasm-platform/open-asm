import {
  API_KEY_LENGTH,
  WORKER_JOIN_KEY_ID_PREFIX,
  WORKER_JOIN_KEY_PREFIX,
  WORKER_JOIN_KEY_TTL_SECONDS,
} from '@/common/constants/app.constants';
import { WorkerScope } from '@/common/enums/enum';
import { RedisService } from '@/services/redis/redis.service';
import { generateToken } from '@/common/utils/gen-token.util';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { WorkerJoinKeyResponseDto } from './dto/workers.dto';

interface WorkerJoinKeyRecordBase {
  /** Public alias of the key, carried by `worker.joined` as `joinKeyId`. */
  id: string;
  createdBy: string;
  createdAt: string;
}

/** A key a worker joins one workspace with. */
export interface WorkspaceJoinKeyRecord extends WorkerJoinKeyRecordBase {
  scope: WorkerScope.WORKSPACE;
  workspaceId: string;
}

/** A key an admin issues for a global (cloud) worker; it has no workspace. */
export interface GlobalJoinKeyRecord extends WorkerJoinKeyRecordBase {
  scope: WorkerScope.CLOUD;
}

/** What `workers:api:<apiKey>` holds. */
export type WorkerJoinKeyRecord = WorkspaceJoinKeyRecord | GlobalJoinKeyRecord;

/** Anything longer is not a key this service issued; skip the Redis lookup. */
const MAX_KEY_LENGTH = 128;

/**
 * One-time worker join keys, stored only in Redis: workspace keys, which
 * join a worker to one workspace, and global keys, which admins issue for
 * global (cloud) workers.
 *
 * Each key lives under two entries with the same TTL: the record at
 * `workers:api:<apiKey>` and an alias `workers:api-id:<id>` → apiKey, so the
 * console can rotate or revoke a key — and match its `worker.joined` event —
 * by id without ever handling the secret again. Expiry is Redis' TTL; there
 * is no cleanup job.
 *
 * Workers joining with the static `OASM_CLOUD_APIKEY` never go through here.
 */
@Injectable()
export class WorkerJoinKeyService {
  constructor(private readonly redisService: RedisService) {}

  /** Issues a fresh key for `workspaceId`, valid for the configured TTL. */
  public async create(
    workspaceId: string,
    userId: string,
  ): Promise<WorkerJoinKeyResponseDto> {
    return this.issue({
      scope: WorkerScope.WORKSPACE,
      id: randomUUID(),
      workspaceId,
      createdBy: userId,
      createdAt: new Date().toISOString(),
    });
  }

  /** Issues a fresh global key on behalf of the admin `userId`. */
  public async createGlobal(userId: string): Promise<WorkerJoinKeyResponseDto> {
    return this.issue({
      scope: WorkerScope.CLOUD,
      id: randomUUID(),
      createdBy: userId,
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * Revokes the key `keyId` (when it still exists and belongs to
   * `workspaceId`) and issues a new one. An already expired or consumed key
   * is simply replaced, which is what an auto-rotate on expiry relies on.
   */
  public async rotate(
    workspaceId: string,
    userId: string,
    keyId: string,
  ): Promise<WorkerJoinKeyResponseDto> {
    await this.revoke(workspaceId, keyId);
    return this.create(workspaceId, userId);
  }

  /** Same as `rotate`, for a global key. */
  public async rotateGlobal(
    userId: string,
    keyId: string,
  ): Promise<WorkerJoinKeyResponseDto> {
    await this.revokeGlobal(keyId);
    return this.createGlobal(userId);
  }

  /** Deletes the key `keyId` if it exists and belongs to `workspaceId`. */
  public async revoke(workspaceId: string, keyId: string): Promise<void> {
    // Never let one workspace delete another's key by guessing its id.
    await this.revokeMatching(
      keyId,
      (record) =>
        record.scope === WorkerScope.WORKSPACE &&
        record.workspaceId === workspaceId,
    );
  }

  /**
   * Deletes the global key `keyId` if it exists. Any admin may revoke any
   * global key; workspace keys are never touched.
   */
  public async revokeGlobal(keyId: string): Promise<void> {
    await this.revokeMatching(
      keyId,
      (record) => record.scope === WorkerScope.CLOUD,
    );
  }

  /**
   * Atomically takes `apiKey` out of Redis and returns its record, or null
   * when it is unknown, expired or already used. GETDEL makes it single-use:
   * of two workers joining with the same key, only one gets the record.
   */
  public async consume(apiKey: string): Promise<WorkerJoinKeyRecord | null> {
    if (!apiKey || apiKey.length > MAX_KEY_LENGTH) return null;

    const client = this.redisService.client;
    const record = this.parse(
      await client.getdel(WORKER_JOIN_KEY_PREFIX + apiKey),
    );
    if (!record) return null;

    await client.del(WORKER_JOIN_KEY_ID_PREFIX + record.id);
    return record;
  }

  private async issue(
    record: WorkerJoinKeyRecord,
  ): Promise<WorkerJoinKeyResponseDto> {
    const apiKey = generateToken(API_KEY_LENGTH);

    await this.redisService.client
      .multi()
      .set(
        WORKER_JOIN_KEY_PREFIX + apiKey,
        JSON.stringify(record),
        'EX',
        WORKER_JOIN_KEY_TTL_SECONDS,
      )
      .set(
        WORKER_JOIN_KEY_ID_PREFIX + record.id,
        apiKey,
        'EX',
        WORKER_JOIN_KEY_TTL_SECONDS,
      )
      .exec();

    return {
      id: record.id,
      apiKey,
      expiresInSeconds: WORKER_JOIN_KEY_TTL_SECONDS,
      expiresAt: new Date(
        Date.now() + WORKER_JOIN_KEY_TTL_SECONDS * 1000,
      ).toISOString(),
    };
  }

  /**
   * Deletes the key `keyId` when it still exists and `belongs` accepts it. A
   * record that cannot be read is left alone: its scope cannot be checked,
   * and it expires with its TTL anyway.
   */
  private async revokeMatching(
    keyId: string,
    belongs: (record: WorkerJoinKeyRecord) => boolean,
  ): Promise<void> {
    const client = this.redisService.client;
    const aliasKey = WORKER_JOIN_KEY_ID_PREFIX + keyId;
    const apiKey = await client.get(aliasKey);
    if (!apiKey) return;

    const record = this.parse(await client.get(WORKER_JOIN_KEY_PREFIX + apiKey));
    if (!record || !belongs(record)) return;

    await client.del(WORKER_JOIN_KEY_PREFIX + apiKey, aliasKey);
  }

  /**
   * Reads a stored record. A record without `scope` was issued before global
   * keys existed and is a workspace key; a global record never carries a
   * workspace.
   */
  private parse(raw: string | null): WorkerJoinKeyRecord | null {
    if (!raw) return null;
    try {
      const record = JSON.parse(raw) as Record<string, unknown>;
      if (
        typeof record.id !== 'string' ||
        typeof record.createdBy !== 'string' ||
        typeof record.createdAt !== 'string'
      ) {
        return null;
      }
      const base = {
        id: record.id,
        createdBy: record.createdBy,
        createdAt: record.createdAt,
      };
      if (record.scope === WorkerScope.CLOUD) {
        if (record.workspaceId !== undefined) return null;
        return { ...base, scope: WorkerScope.CLOUD };
      }
      if (
        (record.scope === undefined ||
          record.scope === WorkerScope.WORKSPACE) &&
        typeof record.workspaceId === 'string'
      ) {
        return {
          ...base,
          scope: WorkerScope.WORKSPACE,
          workspaceId: record.workspaceId,
        };
      }
      return null;
    } catch {
      return null;
    }
  }
}
