/** A workspace member and what they hold right now. */
export interface MemberAccess {
  memberId: string;
  userId: string;
  workspaceId: string;
  /** Union of the permission keys of every group of the member; may hold `*`. */
  permissionKeys: string[];
}

/**
 * What the apikeys module needs from workspace membership. Never cached: a key
 * must feel a permission change on its next use. The adapter lives in
 * infrastructure; apikeys knows only "a set of permission keys", not groups.
 */
export interface MemberPermissionsReader {
  /** @returns null when the user is not a member of the workspace (any more). */
  findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<MemberAccess | null>;
}
export const MEMBER_PERMISSIONS_READER = Symbol('MEMBER_PERMISSIONS_READER');

/** The permission keys that exist; scopes are validated against them. */
export interface PermissionCatalogReader {
  validKeys(): string[];
}
export const PERMISSION_CATALOG_READER = Symbol('PERMISSION_CATALOG_READER');
