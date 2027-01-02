import { InvalidInputError } from '@/common/errors/domain.errors';
import {
  assertCreditAmount,
  isUsable,
  MAX_CREDIT_AMOUNT,
  resolveExpiresAt,
  type GrantWindow,
} from './grant-window';

const utc = (iso: string): Date => new Date(iso);

const startsAt = utc('2026-01-10T09:00:00.000Z');
const expiresAt = utc('2026-02-10T09:00:00.000Z');

describe('assertCreditAmount', () => {
  it.each([1, 500, MAX_CREDIT_AMOUNT])('accepts %p', (amount) => {
    expect(() => assertCreditAmount(amount)).not.toThrow();
  });

  it.each([
    0,
    -1,
    1.5,
    MAX_CREDIT_AMOUNT + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects %p', (amount) => {
    expect(() => assertCreditAmount(amount)).toThrow(InvalidInputError);
  });
});

describe('resolveExpiresAt', () => {
  it('returns an absolute expiresAt as given', () => {
    const resolved = resolveExpiresAt({ startsAt, expiresAt });

    expect(resolved).toEqual(expiresAt);
    expect(resolved).not.toBe(expiresAt);
  });

  it('counts expiresInDays as whole days from startsAt', () => {
    expect(resolveExpiresAt({ startsAt, expiresInDays: 180 })).toEqual(
      utc('2026-07-09T09:00:00.000Z'),
    );
  });

  it('rejects both expiresAt and expiresInDays', () => {
    expect(() =>
      resolveExpiresAt({ startsAt, expiresAt, expiresInDays: 30 }),
    ).toThrow(InvalidInputError);
  });

  it('rejects neither expiresAt nor expiresInDays', () => {
    expect(() => resolveExpiresAt({ startsAt })).toThrow(InvalidInputError);
    expect(() =>
      resolveExpiresAt({ startsAt, expiresAt: null, expiresInDays: null }),
    ).toThrow(InvalidInputError);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects expiresInDays %p', (days) => {
    expect(() =>
      resolveExpiresAt({ startsAt, expiresInDays: days }),
    ).toThrow(InvalidInputError);
  });

  it.each([startsAt, utc('2026-01-10T08:59:59.999Z')])(
    'rejects expiresAt %p, not after startsAt',
    (value) => {
      expect(() => resolveExpiresAt({ startsAt, expiresAt: value })).toThrow(
        InvalidInputError,
      );
    },
  );

  it('accepts exactly 5 years and rejects anything longer', () => {
    const limit = utc('2031-01-10T09:00:00.000Z');

    expect(resolveExpiresAt({ startsAt, expiresAt: limit })).toEqual(limit);
    expect(() =>
      resolveExpiresAt({
        startsAt,
        expiresAt: utc('2031-01-10T09:00:00.001Z'),
      }),
    ).toThrow(InvalidInputError);
  });

  it('applies the 5 year limit to expiresInDays', () => {
    // 2026-01-10 to 2031-01-10 is 1826 days
    expect(resolveExpiresAt({ startsAt, expiresInDays: 1826 })).toEqual(
      utc('2031-01-10T09:00:00.000Z'),
    );
    expect(() =>
      resolveExpiresAt({ startsAt, expiresInDays: 1827 }),
    ).toThrow(InvalidInputError);
    expect(() =>
      resolveExpiresAt({ startsAt, expiresInDays: Number.MAX_SAFE_INTEGER }),
    ).toThrow(InvalidInputError);
  });

  it('rejects invalid dates', () => {
    expect(() =>
      resolveExpiresAt({ startsAt: new Date('nope'), expiresInDays: 1 }),
    ).toThrow(InvalidInputError);
    expect(() =>
      resolveExpiresAt({ startsAt, expiresAt: new Date('nope') }),
    ).toThrow(InvalidInputError);
  });
});

describe('isUsable', () => {
  const grant: GrantWindow = {
    startsAt,
    expiresAt,
    revokedAt: null,
    remaining: 10,
  };

  it('includes startsAt', () => {
    expect(isUsable(grant, startsAt)).toBe(true);
  });

  it('is usable until just before expiresAt', () => {
    expect(isUsable(grant, utc('2026-02-10T08:59:59.999Z'))).toBe(true);
  });

  it('excludes expiresAt', () => {
    expect(isUsable(grant, expiresAt)).toBe(false);
  });

  it('is not usable before it starts', () => {
    expect(isUsable(grant, utc('2026-01-10T08:59:59.999Z'))).toBe(false);
  });

  it('is not usable once revoked', () => {
    expect(
      isUsable(
        { ...grant, revokedAt: utc('2026-01-11T00:00:00.000Z') },
        utc('2026-01-12T00:00:00.000Z'),
      ),
    ).toBe(false);
  });

  it('is not usable with nothing remaining', () => {
    expect(isUsable({ ...grant, remaining: 0 }, startsAt)).toBe(false);
  });
});
