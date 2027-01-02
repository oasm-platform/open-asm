import { InvalidInputError } from '@/common/errors/domain.errors';
import { decodeCreditCursor, encodeCreditCursor } from './credit-cursor';

const forged = (raw: string) => Buffer.from(raw, 'utf8').toString('base64url');

describe('credit history cursor', () => {
  it('round-trips a seq, up to the largest bigint', () => {
    for (const seq of ['1', '42', '9223372036854775807']) {
      expect(decodeCreditCursor(encodeCreditCursor(seq))).toBe(seq);
    }
  });

  it('does not show the seq as it is', () => {
    expect(encodeCreditCursor('123456')).not.toContain('123456');
  });

  it.each([
    ['nothing', ''],
    ['a bare number', '12'],
    ['characters outside base64url', `!${encodeCreditCursor('5')}`],
    ['padding', `${encodeCreditCursor('5')}=`],
    ['no prefix', forged('5')],
    ['zero', forged('seq:0')],
    ['a leading zero', forged('seq:05')],
    ['a negative number', forged('seq:-1')],
    ['more than a bigint', forged('seq:9223372036854775808')],
    ['SQL', forged('seq:1 OR 1=1')],
  ])('refuses %s', (_case, cursor) => {
    expect(() => decodeCreditCursor(cursor)).toThrow(InvalidInputError);
  });
});
