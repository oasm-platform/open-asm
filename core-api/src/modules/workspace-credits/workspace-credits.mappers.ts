/** Picks the fields that may leave the server: everything else is dropped. */
import type {
  CreditGrantDto,
  CreditTransactionDto,
} from './dto/workspace-credits.dto';
import type { CreditGrant, CreditTransaction } from './workspace-credits.port';

export function toCreditGrantDto(grant: CreditGrant): CreditGrantDto {
  return {
    id: grant.id,
    category: grant.category,
    amount: grant.amount,
    remaining: grant.remaining,
    startsAt: grant.startsAt,
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
    transactionId: grant.transactionId,
    createdAt: grant.createdAt,
  };
}

export function toCreditTransactionDto(
  transaction: CreditTransaction,
): CreditTransactionDto {
  return {
    id: transaction.id,
    type: transaction.type,
    status: transaction.status,
    amount: transaction.amount,
    balanceAfter: transaction.balanceAfter,
    sourceTransactionId: transaction.sourceTransactionId,
    grantCategory: transaction.grantCategory,
    grantStartsAt: transaction.grantStartsAt,
    grantExpiresAt: transaction.grantExpiresAt,
    reason: transaction.reason,
    rejectReason: transaction.rejectReason,
    createdAt: transaction.createdAt,
    postedAt: transaction.postedAt,
  };
}
