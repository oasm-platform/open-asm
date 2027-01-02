import { InvalidInputError } from '@/common/errors/domain.errors';
import { allocateDebit, type DebitableGrant } from './debit-allocation';
import {
  allocateRefund,
  type RefundableAllocation,
} from './refund-allocation';

const utc = (iso: string): Date => new Date(iso);

const taken = (
  grantId: string,
  overrides: Partial<RefundableAllocation> = {},
): RefundableAllocation => ({
  grantId,
  category: 'plan',
  startsAt: utc('2026-01-01T00:00:00.000Z'),
  expiresAt: utc('2026-02-01T00:00:00.000Z'),
  seq: '1',
  taken: 30,
  returned: 0,
  ...overrides,
});

const soon = taken('soon', { expiresAt: utc('2026-02-01T00:00:00.000Z') });
const later = taken('later', {
  expiresAt: utc('2026-03-01T00:00:00.000Z'),
  taken: 20,
});

describe('allocateRefund', () => {
  it('returns to the latest expiring grant first', () => {
    expect(allocateRefund([soon, later], 5)).toEqual({
      ok: true,
      allocations: [{ grantId: 'later', amount: 5 }],
    });
  });

  it('never returns more to a grant than was taken from it', () => {
    expect(allocateRefund([soon, later], 25)).toEqual({
      ok: true,
      allocations: [
        { grantId: 'later', amount: 20 },
        { grantId: 'soon', amount: 5 },
      ],
    });
  });

  it('uses the exact reverse of the debit order on ties', () => {
    const grants: DebitableGrant[] = [
      { id: 'plan-10', seq: '10', category: 'plan' as const },
      { id: 'bonus', seq: '11', category: 'bonus' as const },
      { id: 'plan-9', seq: '9', category: 'plan' as const },
      {
        id: 'plan-late-start',
        seq: '1',
        category: 'plan' as const,
        startsAt: utc('2026-01-02T00:00:00.000Z'),
      },
    ].map((g) => ({
      startsAt: utc('2026-01-01T00:00:00.000Z'),
      expiresAt: utc('2026-02-01T00:00:00.000Z'),
      remaining: 1,
      ...g,
    }));
    const debit = allocateDebit(grants, 4).allocations;

    const refund = allocateRefund(
      grants.map((g) => ({ ...g, grantId: g.id, taken: 1, returned: 0 })),
      4,
    );

    expect(debit.map((a) => a.grantId)).toEqual([
      'bonus',
      'plan-9',
      'plan-10',
      'plan-late-start',
    ]);
    expect(refund).toEqual({ ok: true, allocations: [...debit].reverse() });
  });

  it('adds up several refunds of the same debit', () => {
    const rows = [soon, later];
    const returned: Record<string, number> = { soon: 0, later: 0 };
    const refund = (amount: number) => {
      const result = allocateRefund(
        rows.map((row) => ({ ...row, returned: returned[row.grantId] })),
        amount,
      );
      if (result.ok) {
        for (const a of result.allocations) returned[a.grantId] += a.amount;
      }
      return result;
    };

    expect(refund(15)).toEqual({
      ok: true,
      allocations: [{ grantId: 'later', amount: 15 }],
    });
    expect(refund(15)).toEqual({
      ok: true,
      allocations: [
        { grantId: 'later', amount: 5 },
        { grantId: 'soon', amount: 10 },
      ],
    });
    expect(refund(20)).toEqual({
      ok: true,
      allocations: [{ grantId: 'soon', amount: 20 }],
    });
    expect(returned).toEqual({ soon: 30, later: 20 });
    expect(refund(1)).toEqual({ ok: false, reason: 'exceeds-debit' });
  });

  it('accepts a full refund', () => {
    expect(allocateRefund([soon, later], 50)).toEqual({
      ok: true,
      allocations: [
        { grantId: 'later', amount: 20 },
        { grantId: 'soon', amount: 30 },
      ],
    });
  });

  it('rejects more than the debit took', () => {
    expect(allocateRefund([soon, later], 51)).toEqual({
      ok: false,
      reason: 'exceeds-debit',
    });
  });

  it('rejects more than what is still unreturned', () => {
    expect(allocateRefund([{ ...soon, returned: 25 }], 6)).toEqual({
      ok: false,
      reason: 'exceeds-debit',
    });
  });

  it('rejects a refund of a debit that took nothing', () => {
    expect(allocateRefund([], 1)).toEqual({
      ok: false,
      reason: 'exceeds-debit',
    });
  });

  it('does not change its input', () => {
    const rows = [soon, later];

    allocateRefund(rows, 25);

    expect(rows).toEqual([soon, later]);
    expect(later.returned).toBe(0);
  });

  it.each([0, -1, 1.5, 1_000_000_001])('rejects amount %p', (amount) => {
    expect(() => allocateRefund([soon], amount)).toThrow(InvalidInputError);
  });
});
