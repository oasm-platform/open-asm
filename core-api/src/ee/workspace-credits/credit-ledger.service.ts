/**
 * The books of one workspace: the account lock, the settle step and every
 * write to grants, transactions and allocations. Everything that changes a row
 * takes the `EntityManager` of a transaction that holds the account lock.
 */
import type { CreditBalance } from '@/modules/workspace-credits/workspace-credits.port';
import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MoreThan, type EntityManager } from 'typeorm';
import { periodAt } from './domain/credit-period';
import { isUsable, type GrantWindow } from './domain/grant-window';
import { WorkspaceCreditAccount } from './entities/workspace-credit-account.entity';
import { WorkspaceCreditAllocation } from './entities/workspace-credit-allocation.entity';
import { WorkspaceCreditGrant } from './entities/workspace-credit-grant.entity';
import { WorkspaceCreditTransaction } from './entities/workspace-credit-transaction.entity';
import { MAX_CREDIT_BALANCE } from './workspace-credits.constants';

export interface LockedAccount {
  account: WorkspaceCreditAccount;
  /**
   * The database time read **after** the lock was granted (`now()` would be the
   * start of the transaction, which may have waited). One operation uses this
   * one value for every comparison and every row it writes.
   */
  now: Date;
}

/** A row to insert as already posted; the rest defaults to null. */
export type PostedTransaction = Pick<
  WorkspaceCreditTransaction,
  'type' | 'amount' | 'balanceAfter' | 'idempotencyKey'
> &
  Partial<
    Pick<
      WorkspaceCreditTransaction,
      | 'sourceTransactionId'
      | 'grantCategory'
      | 'grantStartsAt'
      | 'grantExpiresAt'
      | 'reason'
      | 'metadata'
      | 'createdBy'
    >
  >;

export interface PlanPeriodOptions {
  /** The anchor changed: a full grant is due even for an already seen start. */
  newAnchor: boolean;
  actorId: string | null;
}

export const sumRemaining = (grants: readonly { remaining: number }[]) =>
  grants.reduce((total, grant) => total + grant.remaining, 0);

/**
 * What the live grants hold at `now`, those not started included. Every check
 * against `MAX_CREDIT_BALANCE`, which keeps the integer columns safe, counts it.
 */
export const liveRemaining = (grants: readonly GrantWindow[], now: Date) =>
  sumRemaining(
    grants.filter((grant) => (grant.revokedAt ?? null) === null && grant.expiresAt > now),
  );

/** How many more credits a plan grant may add at `now`. */
const planRoom = (grants: readonly GrantWindow[], now: Date) =>
  Math.max(0, MAX_CREDIT_BALANCE - liveRemaining(grants, now));

/**
 * What the account can spend at `now`. A period that is due but not opened yet
 * counts with its allowance, so reading never has to write.
 */
function balanceFrom(
  account: Pick<
    WorkspaceCreditAccount,
    'monthlyAllowance' | 'periodAnchor' | 'periodStart' | 'periodEnd'
  >,
  grants: readonly GrantWindow[],
  now: Date,
): CreditBalance {
  const { monthlyAllowance, periodAnchor } = account;
  if (monthlyAllowance === null) return { metered: false };

  let { periodStart, periodEnd } = account;
  let available = sumRemaining(grants.filter((grant) => isUsable(grant, now)));
  if (now.getTime() >= periodEnd.getTime()) {
    ({ start: periodStart, end: periodEnd } = periodAt(periodAnchor, now));
    available += Math.min(monthlyAllowance, planRoom(grants, now));
  }

  return {
    metered: true,
    available,
    monthlyAllowance,
    periodAnchor,
    periodStart,
    periodEnd,
  };
}

@Injectable()
export class CreditLedgerService {
  private readonly logger = new Logger(CreditLedgerService.name);

  /** The database clock, with millisecond precision. */
  async readNow(manager: EntityManager): Promise<Date> {
    const [row] = await manager.query<{ now: Date }[]>('SELECT clock_timestamp() AS "now"');
    return row.now;
  }

  /**
   * Inserts an account that meters nothing yet; the caller fills it in under
   * the lock. False when the workspace already has one.
   */
  async createAccountIfMissing(manager: EntityManager, workspaceId: string): Promise<boolean> {
    const rows = await manager.query<unknown[]>(
      `INSERT INTO ee_workspace_credits
         ("workspaceId", "monthlyAllowance", "periodAnchor", "periodStart", "periodEnd")
       VALUES ($1, NULL, now(), now(), now())
       ON CONFLICT ("workspaceId") DO NOTHING
       RETURNING "workspaceId"`,
      [workspaceId],
    );
    return rows.length > 0;
  }

  /**
   * `FOR NO KEY UPDATE`, held until the outermost transaction ends; null when
   * the workspace has no account. With `nowait` a held lock is an error.
   */
  async lock(
    manager: EntityManager,
    workspaceId: string,
    options: { nowait?: boolean } = {},
  ): Promise<LockedAccount | null> {
    const query = manager
      .createQueryBuilder(WorkspaceCreditAccount, 'account')
      .setLock('for_no_key_update')
      .where('account.workspaceId = :workspaceId', { workspaceId });
    if (options.nowait) query.setOnLocked('nowait');

    const account = await query.getOne();
    return account ? { account, now: await this.readNow(manager) } : null;
  }

  async saveAccount(manager: EntityManager, { account, now }: LockedAccount): Promise<void> {
    const { workspaceId, monthlyAllowance, periodAnchor, periodStart, periodEnd } = account;
    await manager.update(
      WorkspaceCreditAccount,
      { workspaceId },
      { monthlyAllowance, periodAnchor, periodStart, periodEnd, updatedAt: now },
    );
  }

  /**
   * Run by every operation holding the lock before its own work: closes the
   * expired and revoked grants, then opens the period containing `now` when the
   * last one is over. Skipped periods get no grant.
   */
  async settle(manager: EntityManager, locked: LockedAccount): Promise<void> {
    await this.closeGrants(manager, locked);
    if (locked.now.getTime() >= locked.account.periodEnd.getTime()) {
      await this.openPeriod(manager, locked, { newAnchor: false, actorId: null });
    }
  }

  /** Empties the grants that can no longer be spent, with a row for each. */
  async closeGrants(manager: EntityManager, locked: LockedAccount): Promise<void> {
    const { account, now } = locked;
    const grants = await this.openGrants(manager, account.workspaceId);
    const closing = grants.filter(
      (grant) => grant.revokedAt !== null || grant.expiresAt.getTime() <= now.getTime(),
    );
    // Closed grants are not usable, so closing them leaves this unchanged
    const balanceAfter = sumRemaining(grants.filter((grant) => isUsable(grant, now)));

    for (const grant of closing) {
      await this.emptyGrant(manager, locked, grant, {
        type: grant.revokedAt === null ? 'expire' : 'revoke',
        balanceAfter,
      });
    }
  }

  /**
   * Moves the account to the period of its anchor that contains `now` (the
   * first one when the anchor is slightly ahead of this clock), saves it and
   * issues the plan grant of that period.
   */
  async openPeriod(
    manager: EntityManager,
    locked: LockedAccount,
    options: PlanPeriodOptions,
  ): Promise<void> {
    const { account, now } = locked;
    const at = now.getTime() < account.periodAnchor.getTime() ? account.periodAnchor : now;
    const period = periodAt(account.periodAnchor, at);
    account.periodStart = period.start;
    account.periodEnd = period.end;
    await this.saveAccount(manager, locked);

    const allowance = account.monthlyAllowance ?? 0;
    if (allowance <= 0) return;

    let idempotencyKey = `plan:${period.start.toISOString()}`;
    const taken = await this.findTransaction(manager, account.workspaceId, idempotencyKey);
    if (taken) {
      // Settling never grants one period twice
      if (!options.newAnchor && taken.grantCategory === 'plan') return;
      idempotencyKey += `:${account.periodAnchor.toISOString()}`;
    }

    const open = await this.openGrants(manager, account.workspaceId);
    const amount = Math.min(allowance, planRoom(open, now));
    if (amount < allowance) {
      this.logger.warn(
        `Plan grant of workspace ${account.workspaceId} cut from ${allowance} to ${amount} credits by the balance limit`,
      );
      if (amount === 0) return;
    }

    const window = {
      startsAt: period.start,
      expiresAt: period.end,
      remaining: amount,
    };
    const transaction = await this.record(manager, locked, {
      type: 'grant',
      amount,
      balanceAfter:
        (await this.usableTotal(manager, locked)) + (isUsable(window, now) ? amount : 0),
      idempotencyKey,
      grantCategory: 'plan',
      grantStartsAt: period.start,
      grantExpiresAt: period.end,
      createdBy: options.actorId,
    });
    await this.createGrant(manager, locked, transaction);
  }

  /** Grants with credits left, closed or not. */
  openGrants(manager: EntityManager, workspaceId: string): Promise<WorkspaceCreditGrant[]> {
    return manager.find(WorkspaceCreditGrant, {
      where: { workspaceId, remaining: MoreThan(0) },
      order: { seq: 'ASC' },
    });
  }

  async usableGrants(
    manager: EntityManager,
    { account, now }: LockedAccount,
  ): Promise<WorkspaceCreditGrant[]> {
    const grants = await this.openGrants(manager, account.workspaceId);
    return grants.filter((grant) => isUsable(grant, now));
  }

  async usableTotal(manager: EntityManager, locked: LockedAccount): Promise<number> {
    return sumRemaining(await this.usableGrants(manager, locked));
  }

  findTransaction(
    manager: EntityManager,
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<WorkspaceCreditTransaction | null> {
    return manager.findOneBy(WorkspaceCreditTransaction, { workspaceId, idempotencyKey });
  }

  /**
   * Inserts a posted transaction of the locked workspace. The caller adds its
   * allocations (`createGrant`, `allocate`) so that they add up to `amount`.
   */
  async record(
    manager: EntityManager,
    { account, now }: LockedAccount,
    row: PostedTransaction,
  ): Promise<WorkspaceCreditTransaction> {
    const id = randomUUID();
    await manager
      .createQueryBuilder()
      .insert()
      .into(WorkspaceCreditTransaction)
      .values({
        ...row,
        // TypeORM's deep partial type does not accept a `Record` column
        metadata: row.metadata as object | undefined,
        id,
        workspaceId: account.workspaceId,
        status: 'posted',
        createdAt: now,
        postedAt: now,
      })
      .execute();
    return manager.findOneByOrFail(WorkspaceCreditTransaction, { id });
  }

  /**
   * The grant of a `grant` transaction, full, with its allocation. The
   * transaction carries the amount, category and window.
   */
  async createGrant(
    manager: EntityManager,
    { account, now }: LockedAccount,
    transaction: WorkspaceCreditTransaction,
  ): Promise<void> {
    const { grantCategory, grantStartsAt, grantExpiresAt, amount } = transaction;
    if (!grantCategory || !grantStartsAt || !grantExpiresAt) {
      throw new Error(`Transaction ${transaction.id} does not describe a grant`);
    }

    const id = randomUUID();
    await manager.insert(WorkspaceCreditGrant, {
      id,
      workspaceId: account.workspaceId,
      category: grantCategory,
      amount,
      remaining: amount,
      startsAt: grantStartsAt,
      expiresAt: grantExpiresAt,
      transactionId: transaction.id,
      createdAt: now,
    });
    await manager.insert(WorkspaceCreditAllocation, {
      transactionId: transaction.id,
      grantId: id,
      amount,
    });
  }

  /** Adds `amount` (signed) to a grant and writes the matching allocation. */
  async allocate(
    manager: EntityManager,
    { account }: LockedAccount,
    allocation: { transactionId: string; grantId: string; amount: number },
  ): Promise<void> {
    const { grantId, amount } = allocation;
    const result = await manager
      .createQueryBuilder()
      .update(WorkspaceCreditGrant)
      .set({ remaining: () => '"remaining" + :delta' })
      .where('id = :grantId AND "workspaceId" = :workspaceId', {
        grantId,
        workspaceId: account.workspaceId,
      })
      .andWhere('"remaining" + :delta BETWEEN 0 AND "amount"')
      .setParameter('delta', amount)
      .execute();
    if (result.affected !== 1) {
      throw new Error(`Grant ${grantId} cannot move by ${amount} credits`);
    }
    await manager.insert(WorkspaceCreditAllocation, allocation);
  }

  /** Takes everything left in a grant, as an `expire` or `revoke` row. */
  async emptyGrant(
    manager: EntityManager,
    locked: LockedAccount,
    grant: WorkspaceCreditGrant,
    closing: {
      type: 'expire' | 'revoke';
      balanceAfter: number;
      reason?: string;
      createdBy?: string | null;
    },
  ): Promise<void> {
    const { type, ...rest } = closing;
    const transaction = await this.record(manager, locked, {
      ...rest,
      type,
      amount: -grant.remaining,
      // A grant can be closed again after a refund put credits back into it
      idempotencyKey: `${type}:${grant.id}:${randomUUID()}`,
    });
    await this.allocate(manager, locked, {
      transactionId: transaction.id,
      grantId: grant.id,
      amount: -grant.remaining,
    });
  }

  /** The balance inside a transaction that holds the lock. */
  async lockedBalance(manager: EntityManager, locked: LockedAccount): Promise<CreditBalance> {
    const grants = await this.openGrants(manager, locked.account.workspaceId);
    return balanceFrom(locked.account, grants, locked.now);
  }

  /**
   * The balance without a lock or a write. One statement, so that a period
   * being opened concurrently is never counted twice.
   */
  async readBalance(manager: EntityManager, workspaceId: string): Promise<CreditBalance> {
    type Row = Pick<
      WorkspaceCreditAccount,
      'monthlyAllowance' | 'periodAnchor' | 'periodStart' | 'periodEnd'
    > & { now: Date } & (
        | { startsAt: Date; expiresAt: Date; revokedAt: Date | null; remaining: number }
        | { startsAt: null; expiresAt: null; revokedAt: null; remaining: null }
      );

    const rows = await manager.query<Row[]>(
      `WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS "now")
       SELECT clock."now", a."monthlyAllowance", a."periodAnchor", a."periodStart",
              a."periodEnd", g."startsAt", g."expiresAt", g."revokedAt", g."remaining"
         FROM ee_workspace_credits a
        CROSS JOIN clock
         LEFT JOIN ee_workspace_credit_grants g
           ON g."workspaceId" = a."workspaceId" AND g."remaining" > 0
        WHERE a."workspaceId" = $1`,
      [workspaceId],
    );
    if (rows.length === 0) return { metered: false };

    const grants: GrantWindow[] = [];
    for (const row of rows) {
      if (row.remaining !== null) grants.push(row);
    }
    return balanceFrom(rows[0], grants, rows[0].now);
  }
}
