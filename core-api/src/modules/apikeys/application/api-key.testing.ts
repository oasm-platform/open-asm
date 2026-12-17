import { API_KEY_LAST_USED_THROTTLE_MS } from '../../../common/constants/app.constants';
import { ApiKey } from '../domain/api-key.aggregate';
import { disableForTest } from '../domain/api-key.testing';
import type {
  ApiKeyRepository,
  Page,
  PageQuery,
  WorkspaceKeyFilter,
} from '../domain/api-key.repository';
import type {
  KeyOwnerAccount,
  KeyOwnerDirectory,
  KeyOwnerSummary,
} from './key-owner.port';
import type {
  MemberAccess,
  MemberPermissionsReader,
  PermissionCatalogReader,
} from './member-permissions.port';

/** Newest first, ties broken by id: the order of the real list queries. */
const newestFirst = (a: ApiKey, b: ApiKey): number =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);

/**
 * Test double of the ApiKeyRepository port. `keys` are the stored rows; every
 * read hands out a COPY, like a database does, so a caller holding a loaded key
 * is working on a stale snapshot once another call changed the row. The
 * mutating calls are conditional, like the SQL UPDATEs of the real adapter.
 */
export class InMemoryApiKeyRepository implements ApiKeyRepository {
  readonly keys = new Map<string, ApiKey>();
  /** Every row a setDisabledMany / update / deleteMany call looked at, whether or not it changed it. */
  readonly disableAttempts: { id: string; disabled: boolean; byUserId?: string; at: Date }[] = [];
  readonly updateAttempts: { id: string; patch: { name?: string; scopes?: string[] } }[] = [];
  readonly deleteAttempts: { id: string }[] = [];
  readonly touches: {
    workspaceId: string;
    id: string;
    at: Date;
    notBefore: Date;
  }[] = [];

  private static copy(key: ApiKey | undefined): ApiKey | null {
    return key ? ApiKey.restore(key.snapshot()) : null;
  }

  findByPublicId(publicId: string): Promise<ApiKey | null> {
    return Promise.resolve(
      InMemoryApiKeyRepository.copy(
        [...this.keys.values()].find((key) => key.publicId === publicId),
      ),
    );
  }

  findById(workspaceId: string, id: string): Promise<ApiKey | null> {
    const key = this.keys.get(id);
    return Promise.resolve(
      key?.workspaceId === workspaceId ? InMemoryApiKeyRepository.copy(key) : null,
    );
  }

  findByIdUnscoped(id: string): Promise<ApiKey | null> {
    return Promise.resolve(InMemoryApiKeyRepository.copy(this.keys.get(id)));
  }

  findByIds(workspaceId: string, ids: string[]): Promise<ApiKey[]> {
    return Promise.resolve(
      ids.flatMap((id) => {
        const key = this.keys.get(id);
        return key?.workspaceId === workspaceId
          ? [ApiKey.restore(key.snapshot())]
          : [];
      }),
    );
  }

  listByOwner(workspaceId: string, ownerMemberId: string): Promise<ApiKey[]> {
    return Promise.resolve(
      [...this.keys.values()]
        .filter(
          (key) =>
            key.workspaceId === workspaceId &&
            key.ownerMemberId === ownerMemberId,
        )
        .sort(newestFirst)
        .map((key) => ApiKey.restore(key.snapshot())),
    );
  }

  listByWorkspace(
    workspaceId: string,
    page: PageQuery,
    filter: WorkspaceKeyFilter,
  ): Promise<Page<ApiKey>> {
    // Like ILIKE '%text%' with the wildcards escaped: a plain, case-insensitive contains
    const search = filter.search?.toLowerCase();
    const all = [...this.keys.values()]
      .filter(
        (key) =>
          key.workspaceId === workspaceId &&
          (!filter.memberId || key.ownerMemberId === filter.memberId) &&
          (!search ||
            key.name.toLowerCase().includes(search) ||
            key.publicId.toLowerCase().includes(search)) &&
          (!filter.status || key.status(filter.now) === filter.status),
      )
      .sort(newestFirst);
    const start = (page.page - 1) * page.limit;
    return Promise.resolve({
      data: all
        .slice(start, start + page.limit)
        .map((key) => ApiKey.restore(key.snapshot())),
      total: all.length,
      page: page.page,
      limit: page.limit,
    });
  }

  /** Per-member queue: what `pg_advisory_xact_lock` does in the real adapter. */
  private readonly memberLocks = new Map<string, Promise<unknown>>();

  async saveWithinActiveLimit(
    apiKey: ApiKey,
    limit: number,
    now: Date,
  ): Promise<boolean> {
    const previous = this.memberLocks.get(apiKey.ownerMemberId) ?? Promise.resolve();
    const run = previous.then(async () => {
      // Disabled keys count; only an expired one frees its slot (a deleted one is gone)
      const held = [...this.keys.values()].filter(
        (key) =>
          key.workspaceId === apiKey.workspaceId &&
          key.ownerMemberId === apiKey.ownerMemberId &&
          key.status(now) !== 'expired',
      ).length;
      if (held >= limit) return false;
      // A database round trip sits between the count and the insert; without
      // the lock a parallel call would count in this gap
      await Promise.resolve();
      this.keys.set(apiKey.id, ApiKey.restore(apiKey.snapshot()));
      return true;
    });
    this.memberLocks.set(
      apiKey.ownerMemberId,
      run.catch(() => undefined),
    );
    return run;
  }

  /** One statement: every row is judged against the state of the moment, like the SQL. */
  setDisabledMany(
    workspaceId: string,
    ids: string[],
    change: { disabled: boolean; byUserId?: string; at: Date },
  ): Promise<string[]> {
    const changed: string[] = [];
    for (const id of new Set(ids)) {
      this.disableAttempts.push({ id, ...change });
      const key = this.keys.get(id);
      if (!key || key.workspaceId !== workspaceId) continue;
      const done = change.disabled
        ? // WHERE disabledAt IS NULL
          disableForTest(key, change.byUserId ?? '', change.at)
        : // WHERE disabledAt IS NOT NULL AND not expired at `at`
          key.status(change.at) === 'disabled' && key.enable(change.at);
      if (done) changed.push(id);
    }
    return Promise.resolve(changed);
  }

  update(
    workspaceId: string,
    id: string,
    patch: { name?: string; scopes?: string[] },
  ): Promise<boolean> {
    this.updateAttempts.push({ id, patch });
    const key = this.keys.get(id);
    if (!key || key.workspaceId !== workspaceId) return Promise.resolve(false);
    // Only the given columns, in any status
    if (patch.name !== undefined) key.rename(patch.name);
    if (patch.scopes !== undefined) {
      this.keys.set(id, ApiKey.restore({ ...key.snapshot(), scopes: patch.scopes }));
    }
    return Promise.resolve(true);
  }

  deleteMany(workspaceId: string, ids: string[]): Promise<string[]> {
    const deleted: string[] = [];
    for (const id of new Set(ids)) {
      this.deleteAttempts.push({ id });
      const key = this.keys.get(id);
      if (!key || key.workspaceId !== workspaceId) continue;
      this.keys.delete(id);
      deleted.push(id);
    }
    return Promise.resolve(deleted);
  }

  touchLastUsed(
    workspaceId: string,
    id: string,
    at: Date,
    notBefore: Date,
  ): Promise<void> {
    this.touches.push({ workspaceId, id, at, notBefore });
    return Promise.resolve();
  }
}

/** Members of workspaces and what each currently holds; mutate `holds` to change permissions. */
export class FakeMemberPermissions implements MemberPermissionsReader {
  readonly members = new Map<string, MemberAccess>();

  add(
    workspaceId: string,
    userId: string,
    permissionKeys: string[],
    memberId = `member-of-${userId}`,
  ): MemberAccess {
    const member = { memberId, userId, workspaceId, permissionKeys };
    this.members.set(`${workspaceId}:${userId}`, member);
    return member;
  }

  remove(workspaceId: string, userId: string): void {
    this.members.delete(`${workspaceId}:${userId}`);
  }

  findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<MemberAccess | null> {
    return Promise.resolve(this.members.get(`${workspaceId}:${userId}`) ?? null);
  }
}

export class FakeCatalog implements PermissionCatalogReader {
  constructor(private readonly keys: string[]) {}
  validKeys(): string[] {
    return [...this.keys];
  }
}

export class FakeOwners implements KeyOwnerDirectory {
  readonly accounts = new Map<string, KeyOwnerAccount>();

  add(
    id: string,
    overrides: Partial<KeyOwnerAccount> = {},
  ): KeyOwnerAccount {
    const account: KeyOwnerAccount = {
      id,
      email: `${id}@example.com`,
      emailVerified: true,
      name: `User ${id}`,
      image: null,
      role: 'user' as KeyOwnerAccount['role'],
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      banned: false,
      banExpires: null,
      ...overrides,
    };
    this.accounts.set(id, account);
    return account;
  }

  findSummaries(userIds: string[]): Promise<Map<string, KeyOwnerSummary>> {
    const found = new Map<string, KeyOwnerSummary>();
    for (const id of userIds) {
      const account = this.accounts.get(id);
      if (account) {
        found.set(id, { id, name: account.name, image: account.image ?? null });
      }
    }
    return Promise.resolve(found);
  }

  findAccount(userId: string): Promise<KeyOwnerAccount | null> {
    return Promise.resolve(this.accounts.get(userId) ?? null);
  }
}

/** The `notBefore` the authenticator passes: `now` minus the last-used throttle. */
export const touchThreshold = (now: Date): Date =>
  new Date(now.getTime() - API_KEY_LAST_USED_THROTTLE_MS);
