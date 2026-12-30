import { InvalidInputError } from '@/common/errors/domain.errors';

/**
 * Keyset cursor of the host history = base64url(`at` + '|' + `id`), the sort key
 * of the timeline (at DESC, id ASC). Unlike the audit and notification cursors the
 * id is not a UUID but an event id like `port_opened:<uuid>`. The events are
 * compared in memory, so milliseconds are exact here and no part reaches SQL.
 */
const SEPARATOR = '|';
/** Strict unpadded base64url; Node's decoder silently skips invalid chars. */
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const EVENT_ID_RE = /^[a-z_]+:[A-Za-z0-9:_-]+$/;

export interface AssetHistoryCursor {
  at: Date;
  id: string;
}

export function encodeAssetHistoryCursor({ at, id }: AssetHistoryCursor): string {
  return Buffer.from(`${at.toISOString()}${SEPARATOR}${id}`, 'utf8').toString('base64url');
}

/** Inverse of {@link encodeAssetHistoryCursor}; 400 on anything malformed. */
export function decodeAssetHistoryCursor(cursor: string): AssetHistoryCursor {
  const parts = BASE64URL_RE.test(cursor)
    ? Buffer.from(cursor, 'base64url').toString('utf8').split(SEPARATOR)
    : [];
  const at = new Date(parts[0] ?? '');
  // A date that does not survive the round trip is not one we wrote.
  if (
    parts.length !== 2 ||
    Number.isNaN(at.getTime()) ||
    at.toISOString() !== parts[0] ||
    !EVENT_ID_RE.test(parts[1])
  ) {
    throw new InvalidInputError('Invalid cursor');
  }
  return { at, id: parts[1] };
}
