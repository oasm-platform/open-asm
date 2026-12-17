import { pageWindow } from '@/common/dtos/get-many-base.dto';
import { containsLikePattern } from '@/common/utils/like-pattern.util';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  IsNull,
  MoreThan,
  type Repository,
  type SelectQueryBuilder,
} from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import type { ApiKey } from '../domain/api-key.aggregate';
import type {
  ApiKeyRepository,
  Page,
  PageQuery,
  WorkspaceKeyFilter,
} from '../domain/api-key.repository';
import { ApiKeyEntity } from '../entities/api-key.entity';
import { toApiKey, toApiKeyEntity } from './api-key.mapper';

/** The `id` column of each row a statement answered with `RETURNING "id"`. */
const returnedIds = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.map((row: { id: string }) => row.id) : [];

/** TypeORM adapter of the ApiKeyRepository port. */
@Injectable()
export class TypeOrmApiKeyRepository implements ApiKeyRepository {
  constructor(
    @InjectRepository(ApiKeyEntity)
    private readonly repo: Repository<ApiKeyEntity>,
  ) {}

  /** Every read joins the owner's user id (and nothing else of the user). */
  private query(): SelectQueryBuilder<ApiKeyEntity> {
    return this.repo
      .createQueryBuilder('key')
      .innerJoin('key.member', 'member')
      .addSelect('member.id')
      .innerJoin('member.user', 'owner')
      .addSelect('owner.id');
  }

  async findByPublicId(publicId: string): Promise<ApiKey | null> {
    const row = await this.query()
      .where('key.publicId = :publicId', { publicId })
      .getOne();
    return row ? toApiKey(row) : null;
  }

  async findById(workspaceId: string, id: string): Promise<ApiKey | null> {
    const row = await this.query()
      .where('key.id = :id', { id })
      .andWhere('key.workspaceId = :workspaceId', { workspaceId })
      .getOne();
    return row ? toApiKey(row) : null;
  }

  async findByIds(workspaceId: string, ids: string[]): Promise<ApiKey[]> {
    if (ids.length === 0) return [];
    const rows = await this.query()
      .where('key.workspaceId = :workspaceId', { workspaceId })
      .andWhere('key.id IN (:...ids)', { ids })
      .getMany();
    return rows.map(toApiKey);
  }

  async findByIdUnscoped(id: string): Promise<ApiKey | null> {
    const row = await this.query().where('key.id = :id', { id }).getOne();
    return row ? toApiKey(row) : null;
  }

  async listByOwner(
    workspaceId: string,
    ownerMemberId: string,
  ): Promise<ApiKey[]> {
    const rows = await this.query()
      .where('key.workspaceId = :workspaceId', { workspaceId })
      .andWhere('key.memberId = :memberId', { memberId: ownerMemberId })
      .orderBy('key.createdAt', 'DESC')
      .addOrderBy('key.id', 'DESC')
      .getMany();
    return rows.map(toApiKey);
  }

  async listByWorkspace(
    workspaceId: string,
    page: PageQuery,
    filter: WorkspaceKeyFilter,
  ): Promise<Page<ApiKey>> {
    const { limit, offset } = pageWindow(page);
    const query = this.query().where('key.workspaceId = :workspaceId', {
      workspaceId,
    });
    if (filter.memberId) {
      query.andWhere('key.memberId = :memberId', { memberId: filter.memberId });
    }
    if (filter.search) {
      // Escaped by the helper, so % _ and \ in the input match themselves
      query.andWhere(
        "(key.name ILIKE :pattern ESCAPE '\\' OR key.publicId ILIKE :pattern ESCAPE '\\')",
        { pattern: containsLikePattern(filter.search) },
      );
    }
    this.filterByStatus(query, filter);
    const [rows, total] = await query
      .orderBy('key.createdAt', 'DESC')
      .addOrderBy('key.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getManyAndCount();
    return {
      data: rows.map(toApiKey),
      total,
      page: Math.floor(offset / limit) + 1,
      limit,
    };
  }

  /** Mirrors `ApiKey.status(now)`: expired wins over disabled, a key with no expiry never expires. */
  private filterByStatus(
    query: SelectQueryBuilder<ApiKeyEntity>,
    { status, now }: WorkspaceKeyFilter,
  ): void {
    if (status === 'active') {
      query.andWhere(
        '(key.disabledAt IS NULL AND (key.expiresAt IS NULL OR key.expiresAt > :now))',
        { now },
      );
    } else if (status === 'disabled') {
      query.andWhere(
        '(key.disabledAt IS NOT NULL AND (key.expiresAt IS NULL OR key.expiresAt > :now))',
        { now },
      );
    } else if (status === 'expired') {
      query.andWhere('(key.expiresAt IS NOT NULL AND key.expiresAt <= :now)', {
        now,
      });
    }
  }

  /**
   * One transaction that first takes a transaction-scoped advisory lock keyed
   * on the owner member, so a second issue for the same member waits until
   * this one commits and then counts the key it stored. Two members whose ids
   * hash alike only share a lock, never a result. The count is the member's
   * keys that are not expired: disabled ones included, so enabling a key never
   * needs a check and deleting one frees a slot.
   */
  saveWithinActiveLimit(
    apiKey: ApiKey,
    limit: number,
    now: Date,
  ): Promise<boolean> {
    return this.repo.manager.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        apiKey.ownerMemberId,
      ]);
      const keys = manager.getRepository(ApiKeyEntity);
      const owned = {
        workspaceId: apiKey.workspaceId,
        memberId: apiKey.ownerMemberId,
      };
      const active = await keys.count({
        where: [
          { ...owned, expiresAt: IsNull() },
          { ...owned, expiresAt: MoreThan(now) },
        ],
      });
      if (active >= limit) return false;
      await keys.save(toApiKeyEntity(apiKey));
      return true;
    });
  }

  async setDisabledMany(
    workspaceId: string,
    ids: string[],
    { disabled, byUserId, at }: { disabled: boolean; byUserId?: string; at: Date },
  ): Promise<string[]> {
    if (disabled && !byUserId) {
      throw new Error('byUserId is required to disable a key');
    }
    if (ids.length === 0) return [];
    // One statement: the rows that qualify all change together, and RETURNING
    // says exactly which ones did, so the count and the audit rows are exact
    const query = this.repo
      .createQueryBuilder()
      .update(ApiKeyEntity)
      .set(
        disabled
          ? { disabledAt: at, disabledById: byUserId }
          : { disabledAt: null, disabledById: null },
      )
      .where('"workspaceId" = :workspaceId', { workspaceId })
      .andWhere('"id" = ANY(CAST(:ids AS uuid[]))', { ids });
    if (disabled) {
      query.andWhere('"disabledAt" IS NULL');
    } else {
      // An expired key stays dead: expiry only ends
      query
        .andWhere('"disabledAt" IS NOT NULL')
        .andWhere('("expiresAt" IS NULL OR "expiresAt" > :now)', { now: at });
    }
    const result = await query.returning('"id"').updateEntity(false).execute();
    return returnedIds(result.raw);
  }

  async update(
    workspaceId: string,
    id: string,
    patch: { name?: string; scopes?: string[] },
  ): Promise<boolean> {
    // Only the given columns, so an edit can never write a stale state column
    const values: QueryDeepPartialEntity<ApiKeyEntity> = {};
    if (patch.name !== undefined) values.name = patch.name;
    if (patch.scopes !== undefined) values.scopes = patch.scopes;
    if (Object.keys(values).length === 0) throw new Error('Nothing to update');
    const result = await this.repo
      .createQueryBuilder()
      .update(ApiKeyEntity)
      .set(values)
      .where('"id" = :id', { id })
      .andWhere('"workspaceId" = :workspaceId', { workspaceId })
      .updateEntity(false)
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async deleteMany(workspaceId: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const result = await this.repo
      .createQueryBuilder()
      .delete()
      .from(ApiKeyEntity)
      .where('"workspaceId" = :workspaceId', { workspaceId })
      .andWhere('"id" = ANY(CAST(:ids AS uuid[]))', { ids })
      .returning('"id"')
      .execute();
    return returnedIds(result.raw);
  }

  async touchLastUsed(
    workspaceId: string,
    id: string,
    at: Date,
    notBefore: Date,
  ): Promise<void> {
    await this.repo
      .createQueryBuilder()
      .update(ApiKeyEntity)
      .set({ lastUsedAt: at })
      .where('"id" = :id', { id })
      .andWhere('"workspaceId" = :workspaceId', { workspaceId })
      .andWhere('("lastUsedAt" IS NULL OR "lastUsedAt" < :notBefore)', {
        notBefore,
      })
      .updateEntity(false)
      .execute();
  }
}
