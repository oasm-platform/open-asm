import { InvalidInputError } from '@/common/errors/domain.errors';

/**
 * Keyset cursor of the run's job list: base64url(`<createdAt>|<id>`), the sort
 * key of `ORDER BY job."createdAt" DESC, job.id DESC`.
 *
 * `jobs.createdAt` is a Postgres `timestamp` (microseconds, defaulted by the
 * database), while a JS Date holds milliseconds. Round-tripping it through a
 * Date would truncate the key, and the next page would then skip or repeat
 * the rows that share a millisecond. So the key is the column's own
 * wall-clock text, read back with `to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US')`
 * (see RUN_JOBS_CURSOR_KEY_SQL), and is compared as `CAST(:key AS timestamp)`.
 * It has no zone, like the column. Same shape rules as
 * `decodeAgentHttpCursor`, which keeps its own millisecond/UTC format.
 */
const SEPARATOR = '|';
/** Strict unpadded base64url; Node's decoder silently skips invalid chars. */
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const TIMESTAMP_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SQL that yields the cursor's `createdAt` text for a row aliased `job`. */
export const RUN_JOBS_CURSOR_KEY_SQL =
  'to_char("job"."createdAt", \'YYYY-MM-DD"T"HH24:MI:SS.US\')';

export interface RunJobsCursor {
  /** `YYYY-MM-DDTHH24:MI:SS.ffffff`, no zone: the column's wall-clock value. */
  createdAt: string;
  id: string;
}

export function encodeRunJobsCursor(row: RunJobsCursor): string {
  return Buffer.from(`${row.createdAt}${SEPARATOR}${row.id}`, 'utf8').toString(
    'base64url',
  );
}

export function decodeRunJobsCursor(cursor: string): RunJobsCursor {
  if (!BASE64URL_RE.test(cursor)) throw new InvalidInputError('Invalid cursor');
  const parts = Buffer.from(cursor, 'base64url').toString('utf8').split(SEPARATOR);
  if (parts.length !== 2) throw new InvalidInputError('Invalid cursor');
  const [createdAt, id] = parts;
  if (!TIMESTAMP_US_RE.test(createdAt) || !UUID_RE.test(id)) {
    throw new InvalidInputError('Invalid cursor');
  }
  // Shape alone lets '2026-13-45…' through, which Postgres would answer with a 500.
  const wholeSeconds = createdAt.slice(0, 19);
  const date = new Date(`${wholeSeconds}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== wholeSeconds) {
    throw new InvalidInputError('Invalid cursor');
  }
  return { createdAt, id };
}
