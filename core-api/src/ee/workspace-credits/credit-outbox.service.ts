/**
 * The producing side of the outbox: a request is a `pending` transaction
 * written in the caller's transaction. It takes no lock, so it never waits for
 * the workspace's debits; `CreditApplierService` posts it later.
 */
import type {
  CreditTransaction,
  GrantInput,
  RefundInput,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { CreditLedgerService, type PostedTransaction } from './credit-ledger.service';
import { toCreditTransaction } from './credit-mappers';
import { assertCreditAmount, resolveExpiresAt } from './domain/grant-window';
import { WorkspaceCreditAccount } from './entities/workspace-credit-account.entity';
import { WorkspaceCreditTransaction } from './entities/workspace-credit-transaction.entity';
import { assertIdempotencyKey, reusedIdempotencyKey } from './idempotency-key';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** What a request writes; the rest of the row is the same for all of them. */
type PendingRow = Omit<PostedTransaction, 'balanceAfter' | 'idempotencyKey'>;

interface PendingRequest {
  workspaceId: string;
  idempotencyKey: string;
  /** Whether a row found under the key is this very request, sent before. */
  isSame: (row: WorkspaceCreditTransaction) => boolean;
  build: (now: Date) => PendingRow;
}

/**
 * Only what the caller fixed is compared: a defaulted start and a relative
 * expiry resolve to new instants on every call.
 */
function isSameGrant(row: WorkspaceCreditTransaction, input: GrantInput): boolean {
  const { grantStartsAt, grantExpiresAt } = row;
  if (row.type !== 'grant' || !grantStartsAt || !grantExpiresAt) return false;
  const expiry = input.expiresAt
    ? grantExpiresAt.getTime() === input.expiresAt.getTime()
    : grantExpiresAt.getTime() - grantStartsAt.getTime() === input.expiresInDays * MS_PER_DAY;
  return (
    expiry &&
    row.amount === input.amount &&
    row.grantCategory === input.category &&
    (!input.startsAt || grantStartsAt.getTime() === input.startsAt.getTime())
  );
}

@Injectable()
export class CreditOutboxService {
  constructor(private readonly ledger: CreditLedgerService) {}

  async requestGrant(
    manager: EntityManager,
    input: GrantInput,
  ): Promise<CreditTransaction | null> {
    const { workspaceId, amount, category, idempotencyKey } = input;
    assertCreditAmount(amount);
    assertIdempotencyKey(idempotencyKey);

    return this.request(manager, {
      workspaceId,
      idempotencyKey,
      isSame: (row) => isSameGrant(row, input),
      build: (now) => {
        const startsAt = input.startsAt ?? now;
        return {
          type: 'grant',
          amount,
          grantCategory: category,
          grantStartsAt: startsAt,
          // Absolute from here on, so a slow queue never moves it
          grantExpiresAt: resolveExpiresAt({
            startsAt,
            expiresAt: input.expiresAt,
            expiresInDays: input.expiresInDays,
          }),
          reason: input.reason,
          metadata: input.metadata,
          createdBy: input.actorId,
        };
      },
    });
  }

  async requestRefund(
    manager: EntityManager,
    input: RefundInput,
  ): Promise<CreditTransaction | null> {
    const { workspaceId, sourceTransactionId, amount, idempotencyKey } = input;
    assertCreditAmount(amount);
    assertIdempotencyKey(idempotencyKey);

    return this.request(manager, {
      workspaceId,
      idempotencyKey,
      isSame: (row) =>
        row.type === 'refund' &&
        row.amount === amount &&
        row.sourceTransactionId === sourceTransactionId.toLowerCase(),
      build: () => ({
        type: 'refund',
        amount,
        sourceTransactionId,
        reason: input.reason,
        metadata: input.metadata,
        createdBy: input.actorId,
      }),
    });
  }

  /** One row per key and workspace; null while the workspace is not metered. */
  private async request(
    manager: EntityManager,
    { workspaceId, idempotencyKey, isSame, build }: PendingRequest,
  ): Promise<CreditTransaction | null> {
    const account = await manager.findOneBy(WorkspaceCreditAccount, { workspaceId });
    if (!account || account.monthlyAllowance === null) return null;

    let row = await this.ledger.findTransaction(manager, workspaceId, idempotencyKey);
    if (!row) {
      const now = await this.ledger.readNow(manager);
      const values = build(now);
      await manager
        .createQueryBuilder()
        .insert()
        .into(WorkspaceCreditTransaction)
        .values({
          ...values,
          // TypeORM's deep partial type does not accept a `Record` column
          metadata: values.metadata as object | undefined,
          id: randomUUID(),
          workspaceId,
          status: 'pending',
          idempotencyKey,
          createdAt: now,
        })
        .orIgnore()
        .updateEntity(false)
        .execute();
      // This row, or the one a concurrent call committed first
      row = await manager.findOneByOrFail(WorkspaceCreditTransaction, {
        workspaceId,
        idempotencyKey,
      });
    }
    if (!isSame(row)) throw reusedIdempotencyKey();
    return toCreditTransaction(row);
  }
}
