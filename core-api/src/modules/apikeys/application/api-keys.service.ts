import { API_KEY_FORBIDDEN_SCOPES, API_KEY_MAX_ACTIVE_PER_MEMBER } from '@/common/constants/app.constants';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { firstMissingPermission } from '@/common/utils/permission-keys.util';
import { Inject, Injectable } from '@nestjs/common';
import { ApiKey, type ApiKeyStatus } from '../domain/api-key.aggregate';
import { ApiKeyScopes, type ApiKeyPreset } from '../domain/api-key-scopes';
import {
  API_KEY_REPOSITORY,
  type ApiKeyRepository,
  type Page,
  type PageQuery,
} from '../domain/api-key.repository';
import type { ApiKeyDto } from '../dto/api-key.dto';
import { API_KEY_BULK_MAX_IDS } from '../dto/bulk-api-key-ids.dto';
import type { CreateApiKeyResponseDto } from '../dto/create-api-key-response.dto';
import type { GrantableScopesDto } from '../dto/grantable-scopes.dto';
import { toApiKeyDto } from './api-key-view';
import {
  KEY_OWNER_DIRECTORY,
  type KeyOwnerDirectory,
} from './key-owner.port';
import {
  PERMISSION_DESCRIBER,
  type PermissionDescriber,
} from './permission-describer.port';
import {
  MEMBER_PERMISSIONS_READER,
  PERMISSION_CATALOG_READER,
  type MemberAccess,
  type MemberPermissionsReader,
  type PermissionCatalogReader,
} from './member-permissions.port';

/** What a caller asks for when issuing a key: a preset or explicit scopes, and an optional expiry. */
export interface IssueApiKeyRequest {
  name: string;
  preset?: ApiKeyPreset;
  scopes?: string[];
  /** Absent or null: the key never expires. */
  expiresAt?: Date | null;
}

export interface ListWorkspaceApiKeysQuery extends PageQuery {
  /** Only the keys of this workspace member. */
  memberId?: string;
  /** Text found in the key name or public id, case-insensitive; empty is no filter. */
  search?: string;
  /** Only keys in this state at the time of the request. */
  status?: ApiKeyStatus;
}

/** What a caller may change on one of their own keys; at least one field. */
export interface UpdateApiKeyRequest {
  name?: string;
  /** Replaces the scopes; give either a preset or scopes, never both. */
  preset?: ApiKeyPreset;
  scopes?: string[];
}

/** The key after an update, with what the update changed (the facts the audit row needs). */
export interface UpdateApiKeyResult {
  apiKey: ApiKeyDto;
  nameChanged: boolean;
  /** Scopes the stored key gained and lost, not what the owner currently holds. */
  addedScopes: string[];
  removedScopes: string[];
}

/** The public facts of a key a bulk call changed, for the audit row; never its hash, secret or `lastChars`. */
export interface AffectedApiKey {
  id: string;
  publicId: string;
  name: string;
}

/** What a bulk disable, enable or delete did: only the keys it actually changed. */
export interface BulkApiKeyResult {
  /** Keys this call changed or deleted; a key already in the requested state is not counted. */
  count: number;
  /** One entry per counted key, in the order the ids were given. */
  keys: AffectedApiKey[];
}

const MANAGE_PERMISSION = 'apikey.manage';

/** The facts of the keys among `loaded` whose id the repository reported as changed. */
const affected = (loaded: ApiKey[], changedIds: string[]): BulkApiKeyResult => {
  const changed = new Set(changedIds);
  const keys = loaded
    .filter((key) => changed.has(key.id))
    .map((key) => ({ id: key.id, publicId: key.publicId, name: key.name }));
  return { count: keys.length, keys };
};

/**
 * Issues, lists, edits, disables, enables and deletes personal API keys. A key
 * belongs to the member who issued it; you manage your own keys, and a holder
 * of `apikey.manage` may also see, disable, enable and delete everyone's, but
 * only the owner edits a key (name, scopes). A key you may not see is reported
 * as missing, never as forbidden. Every permission is read from the owner's
 * membership at the time of the call; nothing is cached.
 *
 * Every write is a conditional or column-limited statement on the port, never a
 * whole-row save of a copy loaded earlier, so concurrent calls cannot undo each
 * other; the response is built from a fresh read after the write.
 */
@Injectable()
export class ApiKeysService {
  constructor(
    @Inject(API_KEY_REPOSITORY) private readonly repo: ApiKeyRepository,
    @Inject(MEMBER_PERMISSIONS_READER)
    private readonly members: MemberPermissionsReader,
    @Inject(PERMISSION_CATALOG_READER)
    private readonly catalog: PermissionCatalogReader,
    @Inject(KEY_OWNER_DIRECTORY) private readonly owners: KeyOwnerDirectory,
    @Inject(PERMISSION_DESCRIBER)
    private readonly describer: PermissionDescriber,
  ) {}

  /**
   * Issues a key for the caller within their current permissions.
   *
   * @returns the key and the only copy of its plaintext token.
   */
  async issue(
    workspaceId: string,
    userId: string,
    request: IssueApiKeyRequest,
    now = new Date(),
  ): Promise<CreateApiKeyResponseDto> {
    const caller = await this.requireMember(workspaceId, userId);
    const { apiKey, token } = ApiKey.issue(
      {
        workspaceId,
        ownerMemberId: caller.memberId,
        ownerUserId: userId,
        name: request.name,
        preset: request.preset,
        scopes: request.scopes,
        expiresAt: request.expiresAt,
      },
      caller.permissionKeys,
      this.catalog.validKeys(),
      now,
    );
    // Counting and storing are one atomic step, so a burst cannot overshoot the cap
    const stored = await this.repo.saveWithinActiveLimit(
      apiKey,
      API_KEY_MAX_ACTIVE_PER_MEMBER,
      now,
    );
    if (!stored) throw new InvalidInputError('API key limit reached');
    const [view] = await this.toViews(workspaceId, [apiKey], now, [caller]);
    return { apiKey: view, token };
  }

  /** The caller's own keys in the workspace, disabled and expired ones included. */
  async listOwn(
    workspaceId: string,
    userId: string,
    now = new Date(),
  ): Promise<ApiKeyDto[]> {
    const caller = await this.requireMember(workspaceId, userId);
    const keys = await this.repo.listByOwner(workspaceId, caller.memberId);
    return this.toViews(workspaceId, keys, now, [caller]);
  }

  /** Every key of the workspace; the route that calls it requires `apikey.manage`. */
  async listWorkspace(
    workspaceId: string,
    query: ListWorkspaceApiKeysQuery,
    now = new Date(),
  ): Promise<Page<ApiKeyDto>> {
    const page = await this.repo.listByWorkspace(
      workspaceId,
      { page: query.page, limit: query.limit },
      {
        memberId: query.memberId,
        search: query.search,
        status: query.status,
        now,
      },
    );
    return {
      ...page,
      data: await this.toViews(workspaceId, page.data, now),
    };
  }

  async get(
    workspaceId: string,
    userId: string,
    id: string,
    now = new Date(),
  ): Promise<ApiKeyDto> {
    const caller = await this.requireMember(workspaceId, userId);
    const apiKey = await this.findVisible(workspaceId, caller, id, true);
    const [view] = await this.toViews(workspaceId, [apiKey], now, [caller]);
    return view;
  }

  /**
   * Edits one of the caller's OWN keys: the name, the scopes, or both in one
   * write. Other people's keys are not edited, whatever the caller may manage.
   * The scopes follow the rules of issuing, checked against what the owner
   * holds now: a preset or an explicit list, not empty, nothing forbidden,
   * nothing beyond the owner's permissions. A key may be edited in any status;
   * the write touches only the given columns, so a disable, an enable or a use
   * that lands between the load and the write is never undone by it.
   */
  async update(
    workspaceId: string,
    userId: string,
    id: string,
    request: UpdateApiKeyRequest,
    now = new Date(),
  ): Promise<UpdateApiKeyResult> {
    if (
      request.name === undefined &&
      request.preset === undefined &&
      request.scopes === undefined
    ) {
      throw new InvalidInputError('Provide a name, a preset or scopes to update');
    }
    const caller = await this.requireMember(workspaceId, userId);
    const apiKey = await this.findVisible(workspaceId, caller, id, false);

    const nameBefore = apiKey.name;
    const patch: { name?: string; scopes?: string[] } = {};
    // Validate everything on the loaded copy before the single write
    if (request.name !== undefined) {
      apiKey.rename(request.name);
      patch.name = apiKey.name;
    }
    let addedScopes: string[] = [];
    let removedScopes: string[] = [];
    if (request.preset !== undefined || request.scopes !== undefined) {
      const change = apiKey.updateScopes(
        { preset: request.preset, scopes: request.scopes },
        caller.permissionKeys,
        this.catalog.validKeys(),
      );
      patch.scopes = apiKey.scopes.toArray();
      addedScopes = change.added;
      removedScopes = change.removed;
    }

    if (!(await this.repo.update(workspaceId, id, patch))) {
      throw new NotFoundError('API key not found');
    }
    return {
      apiKey: await this.viewFresh(workspaceId, id, now, caller),
      nameChanged: patch.name !== undefined && patch.name !== nameBefore,
      addedScopes,
      removedScopes,
    };
  }

  /**
   * Switches keys off (own, or any with `apikey.manage`); they can be enabled
   * again. All or nothing for the caller: every id must exist in the workspace
   * and be visible to the caller, else 404 for the whole request and nothing
   * changes. Disabling an expired key is allowed. The write is ONE conditional
   * UPDATE, so a key that is already disabled keeps its first
   * `disabledAt`/`disabledById` and is not counted, and a stale read cannot
   * clobber a concurrent change. The controller publishes one
   * `api_key.disabled` per key in `keys`.
   */
  async disableMany(
    workspaceId: string,
    userId: string,
    ids: string[],
    now = new Date(),
  ): Promise<BulkApiKeyResult> {
    const keys = await this.loadVisible(workspaceId, userId, ids);
    const changed = await this.repo.setDisabledMany(workspaceId, ids, {
      disabled: true,
      byUserId: userId,
      at: now,
    });
    return affected(keys, changed);
  }

  /**
   * Switches keys on again (own, or any with `apikey.manage`), all or nothing
   * like `disableMany`. An expired key cannot be enabled (409 for the whole
   * request, whether or not it is disabled): expiry only ends. Enabling an
   * enabled key changes nothing and is not counted. Needs no key-limit check,
   * because disabled keys already count towards the limit. The UPDATE repeats
   * the expiry check, so a key that expires meanwhile is left alone.
   */
  async enableMany(
    workspaceId: string,
    userId: string,
    ids: string[],
    now = new Date(),
  ): Promise<BulkApiKeyResult> {
    const keys = await this.loadVisible(workspaceId, userId, ids);
    // The aggregate refuses an expired key; these are copies, nothing is stored by it
    for (const key of keys) key.enable(now);
    const changed = await this.repo.setDisabledMany(workspaceId, ids, {
      disabled: false,
      at: now,
    });
    return affected(keys, changed);
  }

  /**
   * Deletes keys for good (own, or any with `apikey.manage`), all or nothing
   * like `disableMany`; a key deleted by a parallel call is simply not
   * counted. `keys` carries the public facts of what this call deleted, for
   * the audit rows, since the keys are gone afterwards.
   */
  async deleteMany(
    workspaceId: string,
    userId: string,
    ids: string[],
  ): Promise<BulkApiKeyResult> {
    const keys = await this.loadVisible(workspaceId, userId, ids);
    const deleted = await this.repo.deleteMany(workspaceId, ids);
    return affected(keys, deleted);
  }

  /**
   * What the caller may put on a key, a description of each scope in `lang`,
   * and what each preset would give them now.
   */
  async grantableScopes(
    workspaceId: string,
    userId: string,
    lang: string,
  ): Promise<GrantableScopesDto> {
    const caller = await this.requireMember(workspaceId, userId);
    const catalog = this.catalog.validKeys();
    const scopes = catalog.filter(
      (key) =>
        !API_KEY_FORBIDDEN_SCOPES.includes(key) &&
        firstMissingPermission(caller.permissionKeys, [key]) === null,
    );
    const expand = (preset: ApiKeyPreset): string[] => {
      try {
        return ApiKeyScopes.fromPreset(
          preset,
          caller.permissionKeys,
          catalog,
        ).toArray();
      } catch (error) {
        // A caller holding nothing grantable has an empty preset, not an error
        if (error instanceof InvalidInputError) return [];
        throw error;
      }
    };
    return {
      scopes,
      descriptions: this.describer.describe(scopes, lang),
      presets: { read: expand('read'), write: expand('write') },
    };
  }

  /** The response of a key as stored now; 404 when it is gone. */
  private async viewFresh(
    workspaceId: string,
    id: string,
    now: Date,
    caller: MemberAccess,
  ): Promise<ApiKeyDto> {
    const current = await this.repo.findById(workspaceId, id);
    if (!current) throw new NotFoundError('API key not found');
    const [view] = await this.toViews(workspaceId, [current], now, [caller]);
    return view;
  }

  private async requireMember(
    workspaceId: string,
    userId: string,
  ): Promise<MemberAccess> {
    const member = await this.members.findMembership(workspaceId, userId);
    if (!member) throw new NotFoundError('Workspace member not found');
    return member;
  }

  /**
   * The keys of a bulk call, in the order of `ids`, once every one of them is
   * known to be visible to the caller (see `findVisible`): a single unknown or
   * hidden id is 404 for the lot, so nothing is written for a partly valid list.
   */
  private async loadVisible(
    workspaceId: string,
    userId: string,
    ids: string[],
  ): Promise<ApiKey[]> {
    if (
      ids.length === 0 ||
      ids.length > API_KEY_BULK_MAX_IDS ||
      new Set(ids).size !== ids.length
    ) {
      throw new InvalidInputError('Provide between 1 and 100 distinct API key ids');
    }
    const caller = await this.requireMember(workspaceId, userId);
    const mayManage =
      firstMissingPermission(caller.permissionKeys, [MANAGE_PERMISSION]) === null;
    const found = new Map(
      (await this.repo.findByIds(workspaceId, ids)).map((key) => [key.id, key]),
    );
    return ids.map((id) => {
      const apiKey = found.get(id);
      if (!apiKey || (apiKey.ownerMemberId !== caller.memberId && !mayManage)) {
        throw new NotFoundError('API key not found');
      }
      return apiKey;
    });
  }

  /**
   * The key when the caller may see it: their own, or any when `manageAll` is
   * set and they hold `apikey.manage`. Otherwise the key does not exist for them.
   */
  private async findVisible(
    workspaceId: string,
    caller: MemberAccess,
    id: string,
    manageAll: boolean,
  ): Promise<ApiKey> {
    const apiKey = await this.repo.findById(workspaceId, id);
    const mayManage =
      manageAll &&
      firstMissingPermission(caller.permissionKeys, [MANAGE_PERMISSION]) ===
        null;
    if (
      !apiKey ||
      (apiKey.ownerMemberId !== caller.memberId && !mayManage)
    ) {
      throw new NotFoundError('API key not found');
    }
    return apiKey;
  }

  /**
   * Builds the response of each key with its owner and the owner's permissions
   * read now. `known` are memberships already loaded by the caller.
   */
  private async toViews(
    workspaceId: string,
    keys: ApiKey[],
    now: Date,
    known: MemberAccess[] = [],
  ): Promise<ApiKeyDto[]> {
    const userIds = [...new Set(keys.map((key) => key.ownerUserId))];
    const access = new Map<string, MemberAccess | null>(
      known.map((member) => [member.userId, member]),
    );
    const [summaries] = await Promise.all([
      this.owners.findSummaries(userIds),
      ...userIds
        .filter((userId) => !access.has(userId))
        .map(async (userId) => {
          access.set(
            userId,
            await this.members.findMembership(workspaceId, userId),
          );
        }),
    ]);
    const catalogKeys = this.catalog.validKeys();
    return keys.map((key) => {
      const member = access.get(key.ownerUserId);
      // Another membership row than the key's is a member who left and came back: nothing carries over
      const ownerKeys =
        member && member.memberId === key.ownerMemberId
          ? member.permissionKeys
          : null;
      return toApiKeyDto(
        key,
        summaries.get(key.ownerUserId),
        ownerKeys,
        now,
        catalogKeys,
      );
    });
  }
}
