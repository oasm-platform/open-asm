import { InvalidInputError } from '@/common/errors/domain.errors';
import {
  allocateDebit,
  compareDebitOrder,
  type DebitableGrant,
} from './debit-allocation';

const utc = (iso: string): Date => new Date(iso);

const grant = (
  id: string,
  overrides: Partial<DebitableGrant> = {},
): DebitableGrant => ({
  id,
  category: 'plan',
  startsAt: utc('2026-01-01T00:00:00.000Z'),
  expiresAt: utc('2026-02-01T00:00:00.000Z'),
  seq: '1',
  remaining: 100,
  ...overrides,
});

const order = (grants: DebitableGrant[]): string[] =>
  [...grants].sort(compareDebitOrder).map((g) => g.id);

describe('compareDebitOrder', () => {
  it('takes the earliest expiry first, whatever the other keys say', () => {
    expect(
      order([
        grant('late', {
          category: 'bonus',
          startsAt: utc('2025-01-01T00:00:00.000Z'),
          seq: '1',
          expiresAt: utc('2026-07-09T00:00:00.000Z'),
        }),
        grant('soon', { seq: '2' }),
      ]),
    ).toEqual(['soon', 'late']);
  });

  it('takes bonus before plan on the same expiry', () => {
    expect(
      order([
        grant('plan', { seq: '1' }),
        grant('bonus', {
          category: 'bonus',
          startsAt: utc('2026-01-20T00:00:00.000Z'),
          seq: '2',
        }),
      ]),
    ).toEqual(['bonus', 'plan']);
  });

  it('then takes the earlier startsAt', () => {
    expect(
      order([
        grant('younger', {
          startsAt: utc('2026-01-05T00:00:00.000Z'),
          seq: '1',
        }),
        grant('older', { seq: '2' }),
      ]),
    ).toEqual(['older', 'younger']);
  });

  it('then takes the smaller seq, compared as a number', () => {
    expect(
      order([
        grant('ten', { seq: '10' }),
        grant('nine', { seq: '9' }),
        grant('hundred', { seq: '100' }),
      ]),
    ).toEqual(['nine', 'ten', 'hundred']);
  });

  it('compares seq beyond the safe integer range', () => {
    expect(
      order([
        grant('higher', { seq: '9007199254740993' }),
        grant('lower', { seq: '9007199254740992' }),
      ]),
    ).toEqual(['lower', 'higher']);
  });
});

describe('allocateDebit', () => {
  const first = grant('first', {
    remaining: 30,
    expiresAt: utc('2026-02-01T00:00:00.000Z'),
  });
  const second = grant('second', {
    remaining: 30,
    expiresAt: utc('2026-03-01T00:00:00.000Z'),
  });
  const third = grant('third', {
    remaining: 30,
    expiresAt: utc('2026-04-01T00:00:00.000Z'),
  });

  it('takes from the first grant only when it covers the amount', () => {
    expect(allocateDebit([second, first], 10)).toEqual({
      allocations: [{ grantId: 'first', amount: 10 }],
      shortfall: 0,
    });
  });

  it('empties exactly one grant', () => {
    expect(allocateDebit([second, first], 30)).toEqual({
      allocations: [{ grantId: 'first', amount: 30 }],
      shortfall: 0,
    });
  });

  it('spreads over three grants in debit order', () => {
    expect(allocateDebit([third, first, second], 75)).toEqual({
      allocations: [
        { grantId: 'first', amount: 30 },
        { grantId: 'second', amount: 30 },
        { grantId: 'third', amount: 15 },
      ],
      shortfall: 0,
    });
  });

  it('returns the shortfall and allocates nothing', () => {
    expect(allocateDebit([first, second, third], 100)).toEqual({
      allocations: [],
      shortfall: 10,
    });
  });

  it('is short by the whole amount without grants', () => {
    expect(allocateDebit([], 5)).toEqual({ allocations: [], shortfall: 5 });
  });

  it('skips grants with nothing remaining', () => {
    expect(allocateDebit([{ ...first, remaining: 0 }, second], 5)).toEqual({
      allocations: [{ grantId: 'second', amount: 5 }],
      shortfall: 0,
    });
  });

  it('does not change its input', () => {
    const grants = [second, first];

    allocateDebit(grants, 40);

    expect(grants).toEqual([second, first]);
    expect(first.remaining).toBe(30);
  });

  it.each([0, -1, 1.5, 1_000_000_001])('rejects amount %p', (amount) => {
    expect(() => allocateDebit([first], amount)).toThrow(InvalidInputError);
  });
});
