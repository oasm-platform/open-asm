import { InvalidInputError } from '@/common/errors/domain.errors';
import { decodeRunJobsCursor, encodeRunJobsCursor } from './run-jobs-cursor';

const ID = '3f1c2a8e-6c1b-4d5e-9f00-0a1b2c3d4e5f';
const KEY = '2026-03-04T05:06:07.123456';
const raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

describe('run jobs cursor', () => {
  it('round-trips the microsecond sort key and the id', () => {
    const cursor = encodeRunJobsCursor({ createdAt: KEY, id: ID });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeRunJobsCursor(cursor)).toEqual({ createdAt: KEY, id: ID });
  });

  it('keeps sub-millisecond digits that differ only after the third decimal', () => {
    const a = encodeRunJobsCursor({ createdAt: '2026-03-04T05:06:07.123001', id: ID });
    const b = encodeRunJobsCursor({ createdAt: '2026-03-04T05:06:07.123999', id: ID });
    expect(a).not.toBe(b);
    expect(decodeRunJobsCursor(a).createdAt).toBe('2026-03-04T05:06:07.123001');
    expect(decodeRunJobsCursor(b).createdAt).toBe('2026-03-04T05:06:07.123999');
  });

  it.each([
    ['not base64url', 'not base64!'],
    ['empty', ''],
    ['no separator', raw(KEY)],
    ['too many parts', raw(`${KEY}|${ID}|x`)],
    ['millisecond-only key', raw(`2026-03-04T05:06:07.123|${ID}`)],
    ['zoned key', raw(`2026-03-04T05:06:07.123456Z|${ID}`)],
    ['impossible date', raw(`2026-13-45T05:06:07.123456|${ID}`)],
    ['feb 30', raw(`2026-02-30T05:06:07.123456|${ID}`)],
    ['bad id', raw(`${KEY}|not-a-uuid`)],
    ['sql in id', raw(`${KEY}|${ID}'; DROP TABLE jobs`)],
    ['sql in key', raw(`${KEY}'--|${ID}`)],
  ])('rejects %s', (_, cursor) => {
    expect(() => decodeRunJobsCursor(cursor)).toThrow(InvalidInputError);
  });

  it('rejects a tampered cursor', () => {
    const cursor = encodeRunJobsCursor({ createdAt: KEY, id: ID });
    expect(() => decodeRunJobsCursor(cursor.slice(0, -4))).toThrow(InvalidInputError);
    expect(() => decodeRunJobsCursor(`${cursor}=`)).toThrow(InvalidInputError);
  });
});
