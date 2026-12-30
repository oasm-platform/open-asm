import { InvalidInputError } from '@/common/errors/domain.errors';
import { decodeAssetHistoryCursor, encodeAssetHistoryCursor } from './asset-history-cursor';

const AT = '2026-03-04T05:06:07.123Z';
const ID = 'port_opened:3f1c2a8e-6c1b-4d5e-9f00-0a1b2c3d4e5f';
const raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

describe('asset history cursor', () => {
  it('round-trips the time and the id of an event', () => {
    const cursor = encodeAssetHistoryCursor({ at: new Date(AT), id: ID });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeAssetHistoryCursor(cursor)).toEqual({ at: new Date(AT), id: ID });
  });

  it.each([
    ['not base64url', 'not base64!'],
    ['empty', ''],
    ['no separator', raw(AT)],
    ['too many parts', raw(`${AT}|${ID}|x`)],
    ['no milliseconds', raw(`2026-03-04T05:06:07Z|${ID}`)],
    ['impossible date', raw(`2026-02-30T05:06:07.123Z|${ID}`)],
    ['id without a kind', raw(`${AT}|3f1c2a8e-6c1b-4d5e-9f00-0a1b2c3d4e5f`)],
    ['sql in id', raw(`${AT}|${ID}'; DROP TABLE ports`)],
  ])('rejects %s', (_name, cursor) => {
    expect(() => decodeAssetHistoryCursor(cursor)).toThrow(InvalidInputError);
  });
});
