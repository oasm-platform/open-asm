import type { ApiKey, ApiKeyStatus } from './api-key.aggregate';

export interface PageQuery {
  page: number;
  limit: number;
}

export interface Page<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

/** What the workspace-wide list narrows to; every field but `now` is optional. */
export interface WorkspaceKeyFilter {
  /** Only the keys of this workspace member. */
  memberId?: string;
  /**
   * Plain text, matched case-insensitively anywhere in the key name or the
   * public id. Wildcard characters in it are literal. Empty means no filter.
   */
  search?: string;
  /** Judged at `now`: a key past its expiry is `expired`, disabled or not. */
  status?: ApiKeyStatus;
  /** The time `status` is judged at, passed in so the result is deterministic. */
  now: Date;
}

/** Port of the ApiKey aggregate; the TypeORM adapter lives in infrastructure. */
export interface ApiKeyRepository {
  /** Lookup used when authenticating: the public id is unique across workspaces. */
  findByPublicId(publicId: string): Promise<ApiKey | null>;
  findById(workspaceId: string, id: string): Promise<ApiKey | null>;
  /**
   * Lookup by key id alone, for callers that only hold the id (MCP session
   * re-check, `lastUsedAt` update). Never expose it through an HTTP route:
   * use `findById` there so a key of another workspace stays invisible.
   */
  findByIdUnscoped(id: string): Promise<ApiKey | null>;
  /**
   * The keys of the workspace among `ids`, in no particular order. An id that
   * is unknown, or belongs to another workspace, is simply absent from the answer.
   */
  findByIds(workspaceId: string, ids: string[]): Promise<ApiKey[]>;
  listByOwner(workspaceId: string, ownerMemberId: string): Promise<ApiKey[]>;
  /**
   * Every key of the workspace, newest first, narrowed by `filter`. `total`
   * counts the keys that match the filter, not the whole workspace.
   */
  listByWorkspace(
    workspaceId: string,
    page: PageQuery,
    filter: WorkspaceKeyFilter,
  ): Promise<Page<ApiKey>>;
  /**
   * Stores a new key unless its owner already holds `limit` keys that are not
   * expired at `now`. Disabled keys count: enabling one then never needs a
   * check, and deleting a key frees its slot. Counting and storing are one
   * atomic step per owner: parallel calls for the same member are serialised,
   * so the limit cannot be overshot by a burst.
   *
   * @returns false when the limit was reached and nothing was stored.
   */
  saveWithinActiveLimit(
    apiKey: ApiKey,
    limit: number,
    now: Date,
  ): Promise<boolean>;
  /**
   * Every change to a stored key is a targeted conditional update, never a
   * whole-row write of a copy loaded earlier: a stale copy must not be able to
   * undo a disable, an enable or an edit made in between. Inserting is
   * `saveWithinActiveLimit`.
   *
   * Switches a list of keys off or on in ONE statement, so it is atomic: either
   * every row that qualifies changes or none does. A row changes only when that
   * changes its state: disabling needs `disabledAt IS NULL`, enabling needs
   * `disabledAt IS NOT NULL` and a key that is not expired at `at` (expiry only
   * ends). Every row is limited to the workspace. Whoever loses a race changes
   * nothing, and a repeated call keeps the first `disabledAt`/`disabledById`.
   * `byUserId` is required to disable.
   *
   * @returns the ids this call changed; a key that was already in that state, is
   * expired (enabling) or is not in the workspace is absent from it.
   */
  setDisabledMany(
    workspaceId: string,
    ids: string[],
    change: { disabled: boolean; byUserId?: string; at: Date },
  ): Promise<string[]>;
  /**
   * Writes only the given columns, in any status. It never touches
   * `disabledAt`, `disabledById`, `lastUsedAt` or `expiresAt`, so it cannot
   * undo a disable made after the caller loaded the key. The patch must not be empty.
   *
   * @returns false when no row changed (the key is not in the workspace).
   */
  update(
    workspaceId: string,
    id: string,
    patch: { name?: string; scopes?: string[] },
  ): Promise<boolean>;
  /**
   * Deletes the keys of the workspace among `ids` for good, in one statement.
   *
   * @returns the ids that were deleted; one already gone, or in another
   * workspace, is absent from it.
   */
  deleteMany(workspaceId: string, ids: string[]): Promise<string[]>;
  /** Conditional update: only when `lastUsedAt` is null or older than `notBefore`. */
  touchLastUsed(
    workspaceId: string,
    id: string,
    at: Date,
    notBefore: Date,
  ): Promise<void>;
}

export const API_KEY_REPOSITORY = Symbol('API_KEY_REPOSITORY');
