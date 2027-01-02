/**
 * Which grants a refund goes back to: the reverse of the debit order, so the
 * result is as if the debit had only taken what was really used.
 *
 * Expired and revoked grants receive their share too; closing them afterwards
 * is the caller's job.
 */
import {
  compareDebitOrder,
  type Allocation,
  type DebitOrderKey,
} from './debit-allocation';
import { assertCreditAmount } from './grant-window';

/** What one debit took from one grant, with that grant's order keys. */
export interface RefundableAllocation extends DebitOrderKey {
  grantId: string;
  /** Positive: what the debit took from this grant. */
  taken: number;
  /** Positive: what posted refunds of this debit already gave back to it. */
  returned: number;
}

export type RefundAllocation =
  | { ok: true; allocations: Allocation[] }
  | { ok: false; reason: 'exceeds-debit' };

export function allocateRefund(
  debit: readonly RefundableAllocation[],
  amount: number,
): RefundAllocation {
  assertCreditAmount(amount);

  const allocations: Allocation[] = [];
  let left = amount;
  for (const row of [...debit].sort((a, b) => compareDebitOrder(b, a))) {
    if (left === 0) break;
    const given = Math.min(row.taken - row.returned, left);
    if (given <= 0) continue;
    allocations.push({ grantId: row.grantId, amount: given });
    left -= given;
  }

  return left > 0
    ? { ok: false, reason: 'exceeds-debit' }
    : { ok: true, allocations };
}
