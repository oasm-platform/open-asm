/**
 * The paging cursor of the credit history: the `seq` of the last row of a
 * page, encoded so clients do not rely on it.
 */
import { InvalidInputError } from '@/common/errors/domain.errors';

const PREFIX = 'seq:';
const SEQ = /^seq:([1-9]\d{0,18})$/;
const MAX_BIGINT = BigInt('9223372036854775807');

export function encodeCreditCursor(seq: string): string {
  return Buffer.from(`${PREFIX}${seq}`, 'utf8').toString('base64url');
}

/** The `seq` of a cursor issued by `encodeCreditCursor`; anything else is refused. */
export function decodeCreditCursor(cursor: string): string {
  const seq = SEQ.exec(Buffer.from(cursor, 'base64url').toString('utf8'))?.[1];
  // Node skips characters outside the alphabet, hence the round trip
  if (!seq || BigInt(seq) > MAX_BIGINT || encodeCreditCursor(seq) !== cursor) {
    throw new InvalidInputError('Invalid cursor');
  }
  return seq;
}
