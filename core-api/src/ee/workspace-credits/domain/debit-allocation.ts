/**
 * Which grants a debit takes from: the earliest expiry first, then `bonus`
 * before `plan`, then the earlier `startsAt`, then the smaller `seq`.
 */
import { assertCreditAmount } from './grant-window';

export type GrantCategory = 'plan' | 'bonus';

export interface DebitOrderKey {
  category: GrantCategory;
  startsAt: Date;
  expiresAt: Date;
  /** A `bigint` column, which TypeORM returns as a string. */
  seq: string;
}

export interface DebitableGrant extends DebitOrderKey {
  id: string;
  remaining: number;
}

export interface Allocation {
  grantId: string;
  /** Always positive; the caller signs it (negative for a debit). */
  amount: number;
}

export interface DebitAllocation {
  /** Empty when the grants cannot cover the whole amount. */
  allocations: Allocation[];
  /** Credits missing to cover the amount; 0 when it is covered. */
  shortfall: number;
}

const CATEGORY_RANK: Record<GrantCategory, number> = { bonus: 0, plan: 1 };

function compareSeq(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Sort comparator: the grant to spend first sorts first. */
export function compareDebitOrder(a: DebitOrderKey, b: DebitOrderKey): number {
  return (
    a.expiresAt.getTime() - b.expiresAt.getTime() ||
    CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
    a.startsAt.getTime() - b.startsAt.getTime() ||
    compareSeq(a.seq, b.seq)
  );
}

/**
 * Splits `amount` over the grants, all or nothing. The caller passes only
 * grants that are usable now (`isUsable`); their order does not matter.
 */
export function allocateDebit(
  grants: readonly DebitableGrant[],
  amount: number,
): DebitAllocation {
  assertCreditAmount(amount);

  const allocations: Allocation[] = [];
  let missing = amount;
  for (const grant of [...grants].sort(compareDebitOrder)) {
    if (missing === 0) break;
    const taken = Math.min(grant.remaining, missing);
    if (taken <= 0) continue;
    allocations.push({ grantId: grant.id, amount: taken });
    missing -= taken;
  }

  return missing > 0
    ? { allocations: [], shortfall: missing }
    : { allocations, shortfall: 0 };
}
