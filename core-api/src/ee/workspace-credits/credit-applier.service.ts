/**
 * The posting side of the outbox: turns `pending` transactions into grants and
 * refunds, under the account lock. A request the books cannot take becomes
 * `rejected`; it never throws, so one bad row cannot block the others.
 */
import type { CreditRejectReason } from '@/modules/workspace-credits/workspace-credits.port';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, LessThanOrEqual, type EntityManager } from 'typeorm';
import {
  CreditLedgerService,
  liveRemaining,
  sumRemaining,
  type LockedAccount,
} from './credit-ledger.service';
import { isUsable } from './domain/grant-window';
import { allocateRefund, type RefundableAllocation } from './domain/refund-allocation';
import { WorkspaceCreditTransaction } from './entities/workspace-credit-transaction.entity';
import type { PendingPoster } from './pending-poster';
import { CREDIT_APPLY_BATCH, MAX_CREDIT_BALANCE } from './workspace-credits.constants';
import {
  WORKSPACE_CREDITS_CHANGED_EVENT,
  type WorkspaceCreditsChangedEvent,
} from './workspace-credits.events';

/** A grant the debit being refunded took from, hence one that had started. */
type TakenFrom = RefundableAllocation & { revokedAt: Date | null };

@Injectable()
export class CreditApplierService implements PendingPoster {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: CreditLedgerService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Posts everything waiting, one transaction per batch. Without `wait` a held
   * account lock is an error, so that the queue retries instead of standing by.
   */
  async applyPending(workspaceId: string, options: { wait?: boolean } = {}): Promise<void> {
    let handled: number;
    do {
      handled = await this.dataSource.transaction(async (manager) => {
        const locked = await this.ledger.lock(manager, workspaceId, {
          nowait: !options.wait,
        });
        if (!locked) return this.rejectWithoutAccount(manager, workspaceId);
        await this.ledger.settle(manager, locked);
        return this.postBatch(manager, locked);
      });
      if (handled > 0) {
        const event: WorkspaceCreditsChangedEvent = { workspaceId };
        this.events.emit(WORKSPACE_CREDITS_CHANGED_EVENT, event);
      }
    } while (handled === CREDIT_APPLY_BATCH);
  }

  async postPending(manager: EntityManager, locked: LockedAccount): Promise<void> {
    let handled: number;
    do {
      handled = await this.postBatch(manager, locked);
    } while (handled === CREDIT_APPLY_BATCH);
  }

  /** The oldest requests made up to the time of this operation. */
  private async postBatch(manager: EntityManager, locked: LockedAccount): Promise<number> {
    const rows = await manager.find(WorkspaceCreditTransaction, {
      // A later request would start after `now`; its own job takes it
      where: {
        workspaceId: locked.account.workspaceId,
        status: 'pending',
        createdAt: LessThanOrEqual(locked.now),
      },
      order: { seq: 'ASC' },
      take: CREDIT_APPLY_BATCH,
    });

    for (const row of rows) {
      if (locked.account.monthlyAllowance === null) {
        await this.reject(manager, row, 'not-metered');
      } else if (row.type === 'grant') {
        await this.postGrant(manager, locked, row);
      } else {
        await this.postRefund(manager, locked, row);
      }
    }
    return rows.length;
  }

  private async postGrant(
    manager: EntityManager,
    locked: LockedAccount,
    row: WorkspaceCreditTransaction,
  ): Promise<void> {
    const { now } = locked;
    const { amount, grantStartsAt: startsAt, grantExpiresAt: expiresAt } = row;
    if (!startsAt || !expiresAt || expiresAt.getTime() <= now.getTime()) {
      return this.reject(manager, row, 'expired-before-posting');
    }

    const grants = await this.ledger.openGrants(manager, row.workspaceId);
    if (liveRemaining(grants, now) + amount > MAX_CREDIT_BALANCE) {
      return this.reject(manager, row, 'balance-limit');
    }

    const usableNow = isUsable({ startsAt, expiresAt, remaining: amount }, now);
    const balanceAfter =
      sumRemaining(grants.filter((grant) => isUsable(grant, now))) + (usableNow ? amount : 0);
    await this.markPosted(manager, locked, row, balanceAfter);
    await this.ledger.createGrant(manager, locked, row);
  }

  private async postRefund(
    manager: EntityManager,
    locked: LockedAccount,
    row: WorkspaceCreditTransaction,
  ): Promise<void> {
    const { workspaceId, sourceTransactionId } = row;
    const source =
      sourceTransactionId !== null &&
      (await manager.existsBy(WorkspaceCreditTransaction, {
        id: sourceTransactionId,
        workspaceId,
        type: 'debit',
        status: 'posted',
      }));
    if (!source) return this.reject(manager, row, 'invalid-source');

    const taken = await manager.query<TakenFrom[]>(
      `SELECT g.id AS "grantId", g.category, g.seq, g."startsAt", g."expiresAt",
              g."revokedAt", -d.amount AS taken,
              COALESCE((
                SELECT SUM(r.amount)
                  FROM ee_workspace_credit_allocations r
                  JOIN ee_workspace_credit_transactions t ON t.id = r."transactionId"
                 WHERE t."sourceTransactionId" = $1 AND t."workspaceId" = $2
                   AND t.type = 'refund' AND t.status = 'posted' AND r."grantId" = g.id
              ), 0)::int AS returned
         FROM ee_workspace_credit_allocations d
         JOIN ee_workspace_credit_grants g ON g.id = d."grantId"
        WHERE d."transactionId" = $1`,
      [sourceTransactionId, workspaceId],
    );
    const split = allocateRefund(taken, row.amount);
    if (!split.ok) return this.reject(manager, row, split.reason);

    const closed = new Set(
      taken
        .filter(
          (grant) =>
            grant.revokedAt !== null || grant.expiresAt.getTime() <= locked.now.getTime(),
        )
        .map((grant) => grant.grantId),
    );
    // What a closed grant gets back is taken out again below. The others have
    // started, so their share is spendable at once
    const returned = split.allocations.reduce(
      (total, { grantId, amount }) => (closed.has(grantId) ? total : total + amount),
      0,
    );
    // Credits granted since the debit may leave no room to give these back
    const grants = await this.ledger.openGrants(manager, workspaceId);
    if (liveRemaining(grants, locked.now) + returned > MAX_CREDIT_BALANCE) {
      return this.reject(manager, row, 'balance-limit');
    }
    const balanceAfter =
      sumRemaining(grants.filter((grant) => isUsable(grant, locked.now))) + returned;

    for (const { grantId, amount } of split.allocations) {
      await this.ledger.allocate(manager, locked, { transactionId: row.id, grantId, amount });
    }
    await this.markPosted(manager, locked, row, balanceAfter);

    // Right away, so that the history shows where this share went
    if (split.allocations.some(({ grantId }) => closed.has(grantId))) {
      await this.ledger.closeGrants(manager, locked);
    }
  }

  private markPosted(
    manager: EntityManager,
    { now }: LockedAccount,
    row: WorkspaceCreditTransaction,
    balanceAfter: number,
  ): Promise<void> {
    return this.leavePending(manager, row, { status: 'posted', balanceAfter, postedAt: now });
  }

  private reject(
    manager: EntityManager,
    row: WorkspaceCreditTransaction,
    rejectReason: CreditRejectReason,
  ): Promise<void> {
    return this.leavePending(manager, row, { status: 'rejected', rejectReason });
  }

  private async leavePending(
    manager: EntityManager,
    { id, workspaceId }: WorkspaceCreditTransaction,
    change: Partial<
      Pick<
        WorkspaceCreditTransaction,
        'status' | 'balanceAfter' | 'postedAt' | 'rejectReason'
      >
    >,
  ): Promise<void> {
    const result = await manager.update(
      WorkspaceCreditTransaction,
      { id, workspaceId, status: 'pending' },
      change,
    );
    if (result.affected !== 1) {
      throw new Error(`Transaction ${id} is not pending anymore`);
    }
  }

  /**
   * Requests of a workspace that has no account (it was deleted) can never be
   * posted. One statement, so an account committed meanwhile is seen with its
   * requests.
   */
  private async rejectWithoutAccount(
    manager: EntityManager,
    workspaceId: string,
  ): Promise<number> {
    const result = await manager
      .createQueryBuilder()
      .update(WorkspaceCreditTransaction)
      .set({ status: 'rejected', rejectReason: 'not-metered' })
      .where(`"workspaceId" = :workspaceId AND "status" = 'pending'`, { workspaceId })
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM ee_workspace_credits a WHERE a."workspaceId" = :workspaceId)`,
      )
      .execute();
    return result.affected ?? 0;
  }
}
