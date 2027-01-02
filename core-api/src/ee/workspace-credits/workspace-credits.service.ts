import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { InsufficientCreditsError } from '@/modules/workspace-credits/workspace-credits.errors';
import type {
  CreditBalance,
  CreditGrant,
  CreditTransaction,
  CreditTransactionDetail,
  CreditTransactionPage,
  DebitInput,
  DebitResult,
  GrantInput,
  ListGrantsQuery,
  ListTransactionsQuery,
  RefundInput,
  RevokedGrant,
  RevokeGrantInput,
  SetAllowanceInput,
  WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Inject, Injectable } from '@nestjs/common';
import { DataSource, IsNull, MoreThan, type EntityManager } from 'typeorm';
import { CreditApplierService } from './credit-applier.service';
import { CreditHistoryService } from './credit-history.service';
import { CreditLedgerService, type LockedAccount } from './credit-ledger.service';
import { toCreditGrant, toCreditTransaction } from './credit-mappers';
import { CreditOutboxService } from './credit-outbox.service';
import { MAX_ANCHOR_SKEW_MS } from './domain/credit-period';
import { allocateDebit, compareDebitOrder } from './domain/debit-allocation';
import { assertCreditAmount } from './domain/grant-window';
import { WorkspaceCreditGrant } from './entities/workspace-credit-grant.entity';
import { assertIdempotencyKey, reusedIdempotencyKey } from './idempotency-key';
import { PENDING_POSTER, type PendingPoster } from './pending-poster';
import { WorkspaceCreditsQueue } from './workspace-credits.queue';

/**
 * The metered port, used in control plane mode. Every change of a balance locks
 * the workspace's account, settles it, then does its own work; requests only
 * write to the outbox.
 */
@Injectable()
export class WorkspaceCreditsService implements WorkspaceCreditsPort {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: CreditLedgerService,
    @Inject(PENDING_POSTER) private readonly pendingPoster: PendingPoster,
    private readonly outbox: CreditOutboxService,
    private readonly applier: CreditApplierService,
    private readonly history: CreditHistoryService,
    private readonly queue: WorkspaceCreditsQueue,
  ) {}

  isEnabled(): boolean {
    return true;
  }

  getBalance(workspaceId: string): Promise<CreditBalance> {
    return this.ledger.readBalance(this.dataSource.manager, workspaceId);
  }

  async canAfford(workspaceId: string, amount: number): Promise<boolean> {
    const balance = await this.getBalance(workspaceId);
    return !balance.metered || balance.available >= amount;
  }

  async debit(manager: EntityManager, input: DebitInput): Promise<DebitResult> {
    const { workspaceId, amount, idempotencyKey } = input;
    assertCreditAmount(amount);
    assertIdempotencyKey(idempotencyKey);

    // A savepoint of the caller's transaction: all of it, or nothing
    return manager.transaction(async (savepoint): Promise<DebitResult> => {
      const locked = await this.ledger.lock(savepoint, workspaceId);
      if (!locked || locked.account.monthlyAllowance === null) return { metered: false };

      const existing = await this.ledger.findTransaction(savepoint, workspaceId, idempotencyKey);
      if (existing) {
        if (existing.type !== 'debit' || existing.amount !== -amount) {
          throw reusedIdempotencyKey();
        }
        return { metered: true, transaction: toCreditTransaction(existing) };
      }

      await this.ledger.settle(savepoint, locked);
      let split = await this.splitDebit(savepoint, locked, amount);
      if (split.shortfall > 0) {
        await this.pendingPoster.postPending(savepoint, locked);
        split = await this.splitDebit(savepoint, locked, amount);
      }
      if (split.shortfall > 0) {
        throw new InsufficientCreditsError(amount, amount - split.shortfall);
      }

      const transaction = await this.ledger.record(savepoint, locked, {
        type: 'debit',
        amount: -amount,
        balanceAfter: split.usable - amount,
        idempotencyKey,
        reason: input.reason,
        metadata: input.metadata,
      });
      for (const { grantId, amount: taken } of split.allocations) {
        await this.ledger.allocate(savepoint, locked, {
          transactionId: transaction.id,
          grantId,
          amount: -taken,
        });
      }
      return { metered: true, transaction: toCreditTransaction(transaction) };
    });
  }

  private async splitDebit(manager: EntityManager, locked: LockedAccount, amount: number) {
    const grants = await this.ledger.usableGrants(manager, locked);
    const usable = grants.reduce((total, grant) => total + grant.remaining, 0);
    return { ...allocateDebit(grants, amount), usable };
  }

  requestGrant(manager: EntityManager, input: GrantInput): Promise<CreditTransaction | null> {
    return this.outbox.requestGrant(manager, input);
  }

  requestRefund(manager: EntityManager, input: RefundInput): Promise<CreditTransaction | null> {
    return this.outbox.requestRefund(manager, input);
  }

  publish(workspaceId: string): void {
    this.queue.publish(workspaceId);
  }

  /** Waits for the account lock, so call it outside a transaction holding it. */
  async applyNow(workspaceId: string): Promise<CreditBalance> {
    await this.applier.applyPending(workspaceId, { wait: true });
    return this.getBalance(workspaceId);
  }

  revokeGrant(input: RevokeGrantInput): Promise<RevokedGrant> {
    const { workspaceId, grantId, reason, actorId } = input;
    return this.dataSource.transaction(async (manager) => {
      const locked = await this.ledger.lock(manager, workspaceId);
      if (!locked) throw new NotFoundError();
      await this.ledger.settle(manager, locked);

      const grant = await manager.findOneBy(WorkspaceCreditGrant, {
        id: grantId,
        workspaceId,
      });
      if (!grant) throw new NotFoundError();

      let creditsRevoked = 0;
      if (grant.revokedAt === null) {
        await manager.update(
          WorkspaceCreditGrant,
          { id: grantId, workspaceId },
          { revokedAt: locked.now },
        );
        // Settling emptied it already if it had expired
        if (grant.remaining > 0) {
          creditsRevoked = grant.remaining;
          await this.ledger.emptyGrant(manager, locked, grant, {
            type: 'revoke',
            balanceAfter: await this.ledger.usableTotal(manager, locked),
            reason,
            createdBy: actorId,
          });
        }
      }
      return { balance: await this.ledger.lockedBalance(manager, locked), creditsRevoked };
    });
  }

  async setAllowance(input: SetAllowanceInput): Promise<CreditBalance> {
    const { workspaceId, monthlyAllowance, periodAnchor, includeDuePeriod, actorId } = input;
    if (monthlyAllowance !== null && monthlyAllowance !== 0) {
      assertCreditAmount(monthlyAllowance);
    }
    if (periodAnchor && Number.isNaN(periodAnchor.getTime())) {
      throw new InvalidInputError('periodAnchor must be a valid date');
    }

    // A savepoint when the caller passes its transaction
    return (input.manager ?? this.dataSource.manager).transaction(async (manager) => {
      const created =
        monthlyAllowance !== null &&
        (await this.ledger.createAccountIfMissing(manager, workspaceId));
      const locked = await this.ledger.lock(manager, workspaceId);
      if (!locked) return { metered: false };
      const { account, now } = locked;
      // Under the old allowance, so a new one starts with the next period
      if (!created && !includeDuePeriod) await this.ledger.settle(manager, locked);

      account.monthlyAllowance = monthlyAllowance;
      // A new account starts now unless the plan says otherwise
      const anchor = monthlyAllowance === null ? undefined : (periodAnchor ?? (created ? now : undefined));
      const newAnchor =
        anchor !== undefined &&
        (created || anchor.getTime() !== account.periodAnchor.getTime());
      if (!anchor || !newAnchor) {
        // Under the new one: a due period opens with it
        if (includeDuePeriod) await this.ledger.settle(manager, locked);
        await this.ledger.saveAccount(manager, locked);
        return this.ledger.lockedBalance(manager, locked);
      }

      if (!created && anchor.getTime() < account.periodAnchor.getTime()) {
        throw new InvalidInputError('periodAnchor must not be earlier than the stored one');
      }
      if (anchor.getTime() > now.getTime() + MAX_ANCHOR_SKEW_MS) {
        throw new InvalidInputError('periodAnchor must not be more than 5 minutes in the future');
      }
      account.periodAnchor = anchor;
      await this.ledger.openPeriod(manager, locked, { newAnchor: true, actorId });
      return this.ledger.lockedBalance(manager, locked);
    });
  }

  async listGrants(workspaceId: string, query: ListGrantsQuery): Promise<CreditGrant[]> {
    const { category, includeClosed } = query;
    const { manager } = this.dataSource;
    const grants = await manager.findBy(WorkspaceCreditGrant, {
      workspaceId,
      ...(category && { category }),
      ...(!includeClosed && {
        remaining: MoreThan(0),
        revokedAt: IsNull(),
        // The database clock, like every other time comparison
        expiresAt: MoreThan(await this.ledger.readNow(manager)),
      }),
    });
    return grants.sort(compareDebitOrder).map(toCreditGrant);
  }

  listTransactions(
    workspaceId: string,
    query: ListTransactionsQuery,
  ): Promise<CreditTransactionPage> {
    return this.history.listTransactions(workspaceId, query);
  }

  getTransaction(workspaceId: string, id: string): Promise<CreditTransactionDetail> {
    return this.history.getTransaction(workspaceId, id);
  }
}
