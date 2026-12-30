import type {
  CreditGrant,
  CreditTransaction,
} from '@/modules/workspace-credits/workspace-credits.port';
import type { WorkspaceCreditGrant } from './entities/workspace-credit-grant.entity';
import type { WorkspaceCreditTransaction } from './entities/workspace-credit-transaction.entity';

// Field by field: `seq` spans all workspaces and must not leave this module

export const toCreditGrant = (grant: WorkspaceCreditGrant): CreditGrant => ({
  id: grant.id,
  workspaceId: grant.workspaceId,
  category: grant.category,
  amount: grant.amount,
  remaining: grant.remaining,
  startsAt: grant.startsAt,
  expiresAt: grant.expiresAt,
  revokedAt: grant.revokedAt,
  transactionId: grant.transactionId,
  createdAt: grant.createdAt,
});

export const toCreditTransaction = (
  transaction: WorkspaceCreditTransaction,
): CreditTransaction => ({
  id: transaction.id,
  workspaceId: transaction.workspaceId,
  type: transaction.type,
  status: transaction.status,
  amount: transaction.amount,
  balanceAfter: transaction.balanceAfter,
  idempotencyKey: transaction.idempotencyKey,
  sourceTransactionId: transaction.sourceTransactionId,
  grantCategory: transaction.grantCategory,
  grantStartsAt: transaction.grantStartsAt,
  grantExpiresAt: transaction.grantExpiresAt,
  reason: transaction.reason,
  rejectReason: transaction.rejectReason,
  metadata: transaction.metadata,
  createdBy: transaction.createdBy,
  createdAt: transaction.createdAt,
  postedAt: transaction.postedAt,
});
