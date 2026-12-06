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

const DAY_MS = 86_400_000;

/**
 * The `banExpires` date for a ban of `seconds`. The column is a `date`, so
 * the time of day is lost; storing the day of now + seconds would end a short
 * ban at once. Instead it is the first UTC midnight at or after now + seconds:
 * the ban lasts at least as long as asked, and less than a day longer.
 */
export function banExpiresOn(seconds: number, now: Date = new Date()): string {
  const end = now.getTime() + seconds * 1000;
  return new Date(Math.ceil(end / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}
