/** The ban columns of a workspace, the same three a user row carries. */
export interface WorkspaceBanFields {
  banned?: boolean | null;
  banReason?: string | null;
  /** A `date` column: Postgres hands it back as a `YYYY-MM-DD` string. */
  banExpires?: Date | string | null;
}

/**
 * Whether a workspace is banned right now. Same rule as better-auth's admin
 * plugin applies to a user: flagged, and either permanent (no `banExpires`)
 * or not yet past `banExpires`.
 */
export function isWorkspaceBanned(
  workspace: WorkspaceBanFields | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!workspace?.banned) return false;
  if (!workspace.banExpires) return true;
  return new Date(workspace.banExpires).getTime() >= now.getTime();
}
