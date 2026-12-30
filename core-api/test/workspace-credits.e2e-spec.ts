// First: turns control plane mode on before AppModule is imported
import {
  forgetCredits,
  brokenInvariants,
  daysFromNow,
  MS_PER_DAY,
  removeControlPlaneMode,
  rewindToPeriod,
  seedGrant,
} from './helpers/credits';

import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { CreditLedgerService } from '@/ee/workspace-credits/credit-ledger.service';
import { periodAt, periodStart } from '@/ee/workspace-credits/domain/credit-period';
import { PENDING_POSTER, type PendingPoster } from '@/ee/workspace-credits/pending-poster';
import { InsufficientCreditsError } from '@/modules/workspace-credits/workspace-credits.errors';
import {
  WORKSPACE_CREDITS_PORT,
  type CreditBalance,
  type CreditTransactionPage,
  type DebitInput,
  type DebitResult,
  type WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUser, createWorkspace } from './helpers/workspace';

interface GrantRow {
  id: string;
  category: 'plan' | 'bonus';
  amount: number;
  remaining: number;
  startsAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

interface TransactionRow {
  id: string;
  type: string;
  status: string;
  amount: number;
  balanceAfter: number | null;
  idempotencyKey: string;
}

describe('workspace credits (e2e)', () => {
  let testApp: TestApp;
  let dataSource: DataSource;
  let credits: WorkspaceCreditsPort;
  let ledger: CreditLedgerService;
  let poster: PendingPoster;
  const workspaceIds: string[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    testApp = await createTestApp();
    dataSource = testApp.dataSource;
    credits = testApp.app.get<WorkspaceCreditsPort>(WORKSPACE_CREDITS_PORT, { strict: false });
    ledger = testApp.app.get(CreditLedgerService, { strict: false });
    poster = testApp.app.get<PendingPoster>(PENDING_POSTER, { strict: false });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    expect(await brokenInvariants(dataSource, workspaceIds)).toEqual({ b1: [], b2: [] });
  });

  afterAll(async () => {
    if (!testApp) return;
    await dataSource.query(
      `DELETE FROM ee_workspace_credit_allocations WHERE "grantId" IN
         (SELECT id FROM ee_workspace_credit_grants WHERE "workspaceId" = ANY($1))`,
      [workspaceIds],
    );
    await dataSource.query(
      `DELETE FROM ee_workspace_credit_grants WHERE "workspaceId" = ANY($1)`,
      [workspaceIds],
    );
    await dataSource.query(
      `DELETE FROM ee_workspace_credit_transactions WHERE "workspaceId" = ANY($1)`,
      [workspaceIds],
    );
    await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = ANY($1)`, [
      workspaceIds,
    ]);
    await cleanupE2eData(dataSource, { workspaceIds, userIds });
    await removeControlPlaneMode(dataSource);
    await closeTestApp(testApp.app);
  });

  // An owner each: one user may only own a handful of workspaces
  const newWorkspace = async (): Promise<string> => {
    const user = await createUser(testApp.server, { name: 'E2E credits' });
    userIds.push(user.userId);
    const { id } = await createWorkspace(testApp.server, user);
    workspaceIds.push(id);
    await forgetCredits(dataSource, id);
    return id;
  };

  const setAllowance = (
    workspaceId: string,
    monthlyAllowance: number | null,
    periodAnchor?: Date,
  ) => credits.setAllowance({ workspaceId, monthlyAllowance, periodAnchor, actorId: null });

  /** A metered workspace with a plan of `monthlyAllowance`. */
  const meteredWorkspace = async (monthlyAllowance = 0, anchor?: Date) => {
    const workspaceId = await newWorkspace();
    await setAllowance(workspaceId, monthlyAllowance, anchor);
    return workspaceId;
  };

  const debitInput = (workspaceId: string, amount: number, key: string = randomUUID()) => ({
    workspaceId,
    amount,
    idempotencyKey: key,
    reason: 'e2e debit',
  });

  /** One debit in its own transaction, on its own connection. */
  const debit = (input: DebitInput): Promise<DebitResult> =>
    dataSource.transaction((manager) => credits.debit(manager, input));

  const grantsOf = (workspaceId: string) =>
    dataSource.query<GrantRow[]>(
      `SELECT * FROM ee_workspace_credit_grants WHERE "workspaceId" = $1 ORDER BY seq`,
      [workspaceId],
    );

  const transactionsOf = (workspaceId: string, type?: string) =>
    dataSource.query<TransactionRow[]>(
      `SELECT * FROM ee_workspace_credit_transactions
        WHERE "workspaceId" = $1 AND ($2::text IS NULL OR type = $2)
        ORDER BY seq`,
      [workspaceId, type ?? null],
    );

  const allocationsOf = (transactionId: string) =>
    dataSource.query<{ grantId: string; amount: number }[]>(
      `SELECT "grantId", amount FROM ee_workspace_credit_allocations
        WHERE "transactionId" = $1 ORDER BY amount`,
      [transactionId],
    );

  const accountsOf = (workspaceId: string) =>
    dataSource.query<
      {
        monthlyAllowance: number | null;
        periodAnchor: Date;
        periodStart: Date;
        periodEnd: Date;
      }[]
    >(`SELECT * FROM ee_workspace_credits WHERE "workspaceId" = $1`, [workspaceId]);

  const available = async (workspaceId: string): Promise<number> => {
    const balance = await credits.getBalance(workspaceId);
    if (!balance.metered) throw new Error('expected a metered workspace');
    return balance.available;
  };

  /** Settles under the lock as if the database clock read `at`. */
  const settleAt = (workspaceId: string, at: Date) =>
    dataSource.transaction(async (manager: EntityManager) => {
      const locked = await ledger.lock(manager, workspaceId);
      if (!locked) throw new Error('no credit account');
      await ledger.settle(manager, { ...locked, now: at });
    });

  /** The latest 15th at 14:30 UTC: period 0 of it contains now. */
  const latestFifteenth = (): Date => {
    const now = new Date();
    const anchor = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15, 14, 30, 0, 0),
    );
    if (anchor.getTime() > now.getTime()) anchor.setUTCMonth(anchor.getUTCMonth() - 1);
    return anchor;
  };

  describe('setAllowance and settle', () => {
    it('meters from now when no anchor is given, with millisecond precision', async () => {
      const workspaceId = await newWorkspace();
      const before = Date.now();

      const balance = await setAllowance(workspaceId, 500);

      expect(balance).toMatchObject({ metered: true, available: 500, monthlyAllowance: 500 });
      const [account] = await accountsOf(workspaceId);
      expect(account.periodStart).toEqual(account.periodAnchor);
      expect(account.periodEnd).toEqual(periodStart(account.periodAnchor, 1));
      // A generous margin: the database clock is not the clock of this process
      expect(Math.abs(account.periodAnchor.getTime() - before)).toBeLessThan(60_000);
      const [{ exact }] = await dataSource.query<{ exact: boolean }[]>(
        `SELECT "periodAnchor" = date_trunc('milliseconds', "periodAnchor") AS exact
           FROM ee_workspace_credits WHERE "workspaceId" = $1`,
        [workspaceId],
      );
      expect(exact).toBe(true);

      const [grant] = await grantsOf(workspaceId);
      expect(grant).toMatchObject({ category: 'plan', amount: 500, remaining: 500 });
      const [transaction] = await transactionsOf(workspaceId);
      expect(transaction).toMatchObject({
        type: 'grant',
        status: 'posted',
        amount: 500,
        balanceAfter: 500,
        idempotencyKey: `plan:${account.periodStart.toISOString()}`,
      });
    });

    it('expires the old plan grant and issues the new period, leaving bonuses alone', async () => {
      const anchor = daysFromNow(-70);
      const workspaceId = await meteredWorkspace(1000, anchor);
      const current = periodAt(anchor, new Date());
      await rewindToPeriod(dataSource, workspaceId, anchor, current.index - 1);
      const bonusId = await seedGrant(dataSource, workspaceId, { amount: 40 });

      await setAllowance(workspaceId, 1000);

      const [old, bonus, fresh] = await grantsOf(workspaceId);
      expect(old).toMatchObject({ category: 'plan', remaining: 0 });
      expect(bonus).toMatchObject({ id: bonusId, remaining: 40 });
      expect(fresh).toMatchObject({ category: 'plan', amount: 1000, remaining: 1000 });
      expect(fresh.startsAt).toEqual(current.start);
      expect(fresh.expiresAt).toEqual(current.end);
      const [expired] = await transactionsOf(workspaceId, 'expire');
      expect(expired).toMatchObject({ amount: -1000, status: 'posted', balanceAfter: 40 });
      expect(await available(workspaceId)).toBe(1040);
    });

    it('issues one plan grant however many periods were skipped', async () => {
      const anchor = daysFromNow(-200);
      const workspaceId = await meteredWorkspace(100, anchor);
      const current = periodAt(anchor, new Date());
      await rewindToPeriod(dataSource, workspaceId, anchor, current.index - 3);

      await setAllowance(workspaceId, 100);
      await setAllowance(workspaceId, 100);

      const grants = await grantsOf(workspaceId);
      expect(grants).toHaveLength(2);
      expect(grants[1].startsAt).toEqual(current.start);
      expect(await transactionsOf(workspaceId, 'expire')).toHaveLength(1);
    });

    it('keeps the time of day of an anchor on the 15th at 14:30', async () => {
      const anchor = latestFifteenth();
      const workspaceId = await meteredWorkspace(100, anchor);

      const [first] = await grantsOf(workspaceId);
      expect(first.startsAt).toEqual(anchor);
      expect(first.expiresAt).toEqual(periodStart(anchor, 1));
      expect(first.expiresAt.toISOString()).toMatch(/-15T14:30:00\.000Z$/);

      await settleAt(workspaceId, periodStart(anchor, 1));

      const [, second] = await grantsOf(workspaceId);
      expect(second.startsAt).toEqual(periodStart(anchor, 1));
      expect(second.expiresAt).toEqual(periodStart(anchor, 2));
      expect(second.expiresAt.toISOString()).toMatch(/-15T14:30:00\.000Z$/);
    });

    it('clamps an anchor on 31 January to short months and returns to the 31st', async () => {
      const anchor = new Date('2025-01-31T09:00:00.000Z');
      const workspaceId = await meteredWorkspace(100, anchor);
      await rewindToPeriod(dataSource, workspaceId, anchor, 0);

      await settleAt(workspaceId, new Date('2025-02-28T09:00:00.000Z'));
      await settleAt(workspaceId, new Date('2025-03-31T09:00:00.000Z'));

      const grants = await grantsOf(workspaceId);
      expect(grants.map((grant) => grant.startsAt.toISOString())).toEqual([
        '2025-01-31T09:00:00.000Z',
        '2025-02-28T09:00:00.000Z',
        '2025-03-31T09:00:00.000Z',
      ]);
      expect(grants[2].expiresAt.toISOString()).toBe('2025-04-30T09:00:00.000Z');
    });

    it('issues a full grant on a mid-period upgrade and spends the older one first', async () => {
      const workspaceId = await meteredWorkspace(1000, daysFromNow(-10));
      await debit(debitInput(workspaceId, 100));
      const [starter] = await grantsOf(workspaceId);

      await setAllowance(workspaceId, 5000, daysFromNow(-0.01));

      expect(await available(workspaceId)).toBe(5900);
      const [kept, pro] = await grantsOf(workspaceId);
      expect(kept).toMatchObject({ id: starter.id, remaining: 900 });
      expect(kept.expiresAt).toEqual(starter.expiresAt);
      expect(pro).toMatchObject({ category: 'plan', amount: 5000, remaining: 5000 });

      await debit(debitInput(workspaceId, 950));

      const [afterStarter, afterPro] = await grantsOf(workspaceId);
      expect(afterStarter.remaining).toBe(0);
      expect(afterPro.remaining).toBe(4950);
    });

    it('issues a grant when the new anchor is the start of a period already granted', async () => {
      const anchor = daysFromNow(-45);
      const workspaceId = await meteredWorkspace(100, anchor);

      await setAllowance(workspaceId, 300, periodAt(anchor, new Date()).start);

      expect((await grantsOf(workspaceId)).map((grant) => grant.amount)).toEqual([100, 300]);
    });

    it('grants nothing more for the same anchor and applies a new allowance next period', async () => {
      const anchor = daysFromNow(-40);
      const workspaceId = await meteredWorkspace(1000, anchor);
      const current = periodAt(anchor, new Date());

      await setAllowance(workspaceId, 1000, anchor);
      await setAllowance(workspaceId, 2000, anchor);
      await setAllowance(workspaceId, 3000);

      let grants = await grantsOf(workspaceId);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({ amount: 1000, remaining: 1000 });
      expect((await accountsOf(workspaceId))[0].monthlyAllowance).toBe(3000);

      await rewindToPeriod(dataSource, workspaceId, anchor, current.index - 1);
      await setAllowance(workspaceId, 3000);

      grants = await grantsOf(workspaceId);
      expect(grants.map((grant) => grant.amount)).toEqual([1000, 3000]);
    });

    it('applies a raised zero allowance from the next period, not the current one', async () => {
      const anchor = daysFromNow(-40);
      const workspaceId = await meteredWorkspace(0, anchor);
      await dataSource.query(
        `UPDATE ee_workspace_credits SET "periodStart" = $2, "periodEnd" = $3
          WHERE "workspaceId" = $1`,
        [workspaceId, anchor, periodStart(anchor, 1)],
      );

      await setAllowance(workspaceId, 700);

      expect(await grantsOf(workspaceId)).toHaveLength(0);
      expect(await available(workspaceId)).toBe(0);
    });

    it('opens the period containing now for an anchor older than a month', async () => {
      const anchor = daysFromNow(-75);
      const workspaceId = await meteredWorkspace(100, anchor);
      const current = periodAt(anchor, new Date());

      const [grant] = await grantsOf(workspaceId);
      expect(current.index).toBeGreaterThanOrEqual(2);
      expect(grant.startsAt).toEqual(current.start);
      expect(grant.expiresAt).toEqual(current.end);
    });

    it('refuses an anchor in the future or earlier than the stored one', async () => {
      const fresh = await newWorkspace();
      const inTenMinutes = new Date(Date.now() + 10 * 60_000);

      await expect(setAllowance(fresh, 100, inTenMinutes)).rejects.toBeInstanceOf(
        InvalidInputError,
      );
      expect(await accountsOf(fresh)).toHaveLength(0);
      expect(await transactionsOf(fresh)).toHaveLength(0);

      const anchor = daysFromNow(-5);
      const workspaceId = await meteredWorkspace(100, anchor);

      await expect(setAllowance(workspaceId, 200, inTenMinutes)).rejects.toBeInstanceOf(
        InvalidInputError,
      );
      await expect(
        setAllowance(workspaceId, 200, new Date(anchor.getTime() - 1)),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect((await accountsOf(workspaceId))[0].monthlyAllowance).toBe(100);
      expect(await grantsOf(workspaceId)).toHaveLength(1);
    });

    it('refuses an allowance that is not a whole number from 0', async () => {
      const workspaceId = await newWorkspace();

      for (const allowance of [-1, 1.5, 1_000_000_001, Number.NaN]) {
        await expect(setAllowance(workspaceId, allowance)).rejects.toBeInstanceOf(
          InvalidInputError,
        );
      }
      expect(await accountsOf(workspaceId)).toHaveLength(0);
    });

    it('stops metering on a null allowance and keeps grants and history', async () => {
      const workspaceId = await meteredWorkspace(100);

      expect(await setAllowance(workspaceId, null)).toEqual({ metered: false });

      expect(await credits.getBalance(workspaceId)).toEqual({ metered: false });
      expect(await grantsOf(workspaceId)).toHaveLength(1);
      expect(await transactionsOf(workspaceId)).toHaveLength(1);
      expect(await debit(debitInput(workspaceId, 5))).toEqual({ metered: false });
    });

    it('writes no account for a null allowance on an unknown workspace', async () => {
      const workspaceId = await newWorkspace();

      expect(await setAllowance(workspaceId, null)).toEqual({ metered: false });

      expect(await accountsOf(workspaceId)).toHaveLength(0);
    });

    it('creates one account and one grant under concurrent first calls', async () => {
      const workspaceId = await newWorkspace();
      const anchor = daysFromNow(-1);

      await Promise.all(
        Array.from({ length: 10 }, () => setAllowance(workspaceId, 100, anchor)),
      );

      expect(await accountsOf(workspaceId)).toHaveLength(1);
      expect(await grantsOf(workspaceId)).toHaveLength(1);
    });

    it('joins the transaction of the caller', async () => {
      const workspaceId = await newWorkspace();
      const rollback = new Error('rollback');

      await expect(
        dataSource.transaction(async (manager) => {
          const balance = await credits.setAllowance({
            workspaceId,
            monthlyAllowance: 100,
            actorId: null,
            manager,
          });
          expect(balance).toMatchObject({ metered: true, available: 100 });
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      expect(await accountsOf(workspaceId)).toHaveLength(0);
      expect(await transactionsOf(workspaceId)).toHaveLength(0);
    });

    it('leaves nothing when refused inside a transaction the caller commits', async () => {
      const workspaceId = await newWorkspace();

      await dataSource.transaction(async (manager) => {
        await expect(
          credits.setAllowance({
            workspaceId,
            monthlyAllowance: 100,
            periodAnchor: daysFromNow(1),
            actorId: null,
            manager,
          }),
        ).rejects.toBeInstanceOf(InvalidInputError);
      });

      expect(await accountsOf(workspaceId)).toHaveLength(0);
    });
  });

  describe('getBalance, canAfford and listGrants', () => {
    it('is unmetered without an account', async () => {
      const workspaceId = await newWorkspace();

      expect(credits.isEnabled()).toBe(true);
      expect(await credits.getBalance(workspaceId)).toEqual({ metered: false });
      expect(await credits.canAfford(workspaceId, 1_000_000)).toBe(true);
      expect(await credits.listGrants(workspaceId, {})).toEqual([]);
    });

    it('excludes expired grants and counts the plan not yet issued, writing nothing', async () => {
      const anchor = daysFromNow(-70);
      const workspaceId = await meteredWorkspace(1000, anchor);
      const current = periodAt(anchor, new Date());
      await rewindToPeriod(dataSource, workspaceId, anchor, current.index - 1);
      await seedGrant(dataSource, workspaceId, {
        amount: 500,
        startsAt: daysFromNow(-10),
        expiresAt: daysFromNow(-1),
      });
      await seedGrant(dataSource, workspaceId, { amount: 7 });
      const rows = async () => ({
        accounts: await accountsOf(workspaceId),
        grants: await grantsOf(workspaceId),
        transactions: await transactionsOf(workspaceId),
      });
      const before = await rows();

      const balance: CreditBalance = await credits.getBalance(workspaceId);

      expect(balance).toEqual({
        metered: true,
        available: 1007,
        monthlyAllowance: 1000,
        periodAnchor: anchor,
        periodStart: current.start,
        periodEnd: current.end,
      });
      expect(await credits.canAfford(workspaceId, 1007)).toBe(true);
      expect(await credits.canAfford(workspaceId, 1008)).toBe(false);
      expect(await rows()).toEqual(before);
    });

    it('does not count a grant before its start', async () => {
      const workspaceId = await meteredWorkspace();
      await seedGrant(dataSource, workspaceId, {
        amount: 100,
        startsAt: new Date(Date.now() + MS_PER_DAY),
      });

      expect(await available(workspaceId)).toBe(0);
      await expect(debit(debitInput(workspaceId, 1))).rejects.toBeInstanceOf(
        InsufficientCreditsError,
      );
    });

    it('lists open grants in spending order, and the closed ones on request', async () => {
      const workspaceId = await meteredWorkspace();
      const later = await seedGrant(dataSource, workspaceId, {
        amount: 10,
        expiresAt: daysFromNow(30),
      });
      const sooner = await seedGrant(dataSource, workspaceId, {
        category: 'plan',
        amount: 20,
        expiresAt: daysFromNow(10),
      });
      const upcoming = await seedGrant(dataSource, workspaceId, {
        amount: 30,
        startsAt: daysFromNow(5),
        expiresAt: daysFromNow(60),
      });
      const expired = await seedGrant(dataSource, workspaceId, {
        amount: 40,
        startsAt: daysFromNow(-10),
        expiresAt: daysFromNow(-1),
      });
      const revoked = await seedGrant(dataSource, workspaceId, { amount: 50 });
      await credits.revokeGrant({ workspaceId, grantId: revoked, actorId: null });
      const other = await meteredWorkspace(5);

      const open = await credits.listGrants(workspaceId, {});
      const all = await credits.listGrants(workspaceId, { includeClosed: true });
      const plans = await credits.listGrants(workspaceId, {
        category: 'plan',
        includeClosed: true,
      });

      expect(open.map((grant) => grant.id)).toEqual([sooner, later, upcoming]);
      expect(all.map((grant) => grant.id).sort()).toEqual(
        [sooner, later, upcoming, expired, revoked].sort(),
      );
      expect(plans.map((grant) => grant.id)).toEqual([sooner]);
      expect(open[0]).toEqual({
        id: sooner,
        workspaceId,
        category: 'plan',
        amount: 20,
        remaining: 20,
        startsAt: expect.any(Date),
        expiresAt: expect.any(Date),
        revokedAt: null,
        transactionId: expect.any(String),
        createdAt: expect.any(Date),
      });
      expect((await credits.listGrants(other, {})).map((grant) => grant.amount)).toEqual([5]);
    });
  });

  describe('debit', () => {
    const outcomes = (results: PromiseSettledResult<DebitResult>[]) => {
      const rejected = results.filter((result) => result.status === 'rejected');
      for (const result of rejected) {
        expect(result.reason).toBeInstanceOf(InsufficientCreditsError);
      }
      return { succeeded: results.length - rejected.length, refused: rejected.length };
    };

    it('lets exactly ten of fifty concurrent debits of 10 take a grant of 100', async () => {
      const workspaceId = await meteredWorkspace(100);

      const results = await Promise.allSettled(
        Array.from({ length: 50 }, () => debit(debitInput(workspaceId, 10))),
      );

      expect(outcomes(results)).toEqual({ succeeded: 10, refused: 40 });
      expect((await grantsOf(workspaceId))[0].remaining).toBe(0);
      expect(await transactionsOf(workspaceId, 'debit')).toHaveLength(10);
    });

    it('lets exactly six of ten concurrent debits empty two grants of 30', async () => {
      const workspaceId = await meteredWorkspace(30);
      await seedGrant(dataSource, workspaceId, { amount: 30 });

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => debit(debitInput(workspaceId, 10))),
      );

      expect(outcomes(results)).toEqual({ succeeded: 6, refused: 4 });
      expect((await grantsOf(workspaceId)).map((grant) => grant.remaining)).toEqual([0, 0]);
    });

    it('takes across grants, earliest expiry first, in one transaction', async () => {
      const workspaceId = await meteredWorkspace();
      const b = await seedGrant(dataSource, workspaceId, {
        amount: 100,
        expiresAt: daysFromNow(60),
      });
      const a = await seedGrant(dataSource, workspaceId, {
        amount: 30,
        expiresAt: daysFromNow(30),
      });

      const result = await debit({
        ...debitInput(workspaceId, 50, 'run-1'),
        metadata: { tool: 'nuclei', hosts: 5 },
      });

      expect(result).toEqual({
        metered: true,
        transaction: {
          id: expect.any(String),
          workspaceId,
          type: 'debit',
          status: 'posted',
          amount: -50,
          balanceAfter: 80,
          idempotencyKey: 'run-1',
          sourceTransactionId: null,
          grantCategory: null,
          grantStartsAt: null,
          grantExpiresAt: null,
          reason: 'e2e debit',
          rejectReason: null,
          metadata: { tool: 'nuclei', hosts: 5 },
          createdBy: null,
          createdAt: expect.any(Date),
          postedAt: expect.any(Date),
        },
      });
      const grants = await grantsOf(workspaceId);
      expect(grants.find((grant) => grant.id === a)?.remaining).toBe(0);
      expect(grants.find((grant) => grant.id === b)?.remaining).toBe(80);
      const debits = await transactionsOf(workspaceId, 'debit');
      expect(debits).toHaveLength(1);
      expect(await allocationsOf(debits[0].id)).toEqual([
        { grantId: a, amount: -30 },
        { grantId: b, amount: -20 },
      ]);
    });

    it('never takes an expired grant, even before it has an expire row', async () => {
      const workspaceId = await meteredWorkspace();
      const expired = await seedGrant(dataSource, workspaceId, {
        amount: 50,
        startsAt: daysFromNow(-10),
        expiresAt: daysFromNow(-1),
      });
      await seedGrant(dataSource, workspaceId, { amount: 10 });

      await expect(debit(debitInput(workspaceId, 20))).rejects.toMatchObject({
        required: 20,
        available: 10,
      });
      expect(await transactionsOf(workspaceId, 'expire')).toHaveLength(0);

      await debit(debitInput(workspaceId, 10));

      const [closed] = await transactionsOf(workspaceId, 'expire');
      expect(closed.amount).toBe(-50);
      expect(await allocationsOf(closed.id)).toEqual([{ grantId: expired, amount: -50 }]);
    });

    it('records one transaction for twenty concurrent calls with one key', async () => {
      const workspaceId = await meteredWorkspace(100);
      const input = debitInput(workspaceId, 10, 'same-key');

      const results = await Promise.all(Array.from({ length: 20 }, () => debit(input)));

      const ids = results.map((result) => (result.metered ? result.transaction.id : null));
      expect(new Set(ids).size).toBe(1);
      expect(await transactionsOf(workspaceId, 'debit')).toHaveLength(1);
      expect(await available(workspaceId)).toBe(90);
    });

    it('returns the first result even when nothing is left to take', async () => {
      const workspaceId = await meteredWorkspace(10);
      const input = debitInput(workspaceId, 10, 'all-of-it');
      const first = await debit(input);

      expect(await debit(input)).toEqual(first);
    });

    it('refuses a key already used with another amount or type', async () => {
      const workspaceId = await meteredWorkspace(100);
      await debit(debitInput(workspaceId, 10, 'reused'));
      const [{ idempotencyKey }] = await transactionsOf(workspaceId, 'grant');

      await expect(debit(debitInput(workspaceId, 11, 'reused'))).rejects.toBeInstanceOf(
        InvalidInputError,
      );
      await expect(
        debit(debitInput(workspaceId, 100, idempotencyKey)),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(await available(workspaceId)).toBe(90);
    });

    it('scopes a key to its workspace', async () => {
      const first = await meteredWorkspace(100);
      const second = await meteredWorkspace(100);

      await debit(debitInput(first, 10, 'shared'));
      await debit(debitInput(second, 20, 'shared'));

      expect(await available(first)).toBe(90);
      expect(await available(second)).toBe(80);
    });

    it('refuses a bad amount or key', async () => {
      const workspaceId = await meteredWorkspace(100);

      for (const amount of [0, -1, 1.5, 1_000_000_001]) {
        await expect(debit(debitInput(workspaceId, amount))).rejects.toBeInstanceOf(
          InvalidInputError,
        );
      }
      for (const key of ['', 'k'.repeat(201)]) {
        await expect(debit(debitInput(workspaceId, 1, key))).rejects.toBeInstanceOf(
          InvalidInputError,
        );
      }
      expect(await transactionsOf(workspaceId, 'debit')).toHaveLength(0);
    });

    it('leaves nothing behind when the caller catches the refusal and commits', async () => {
      const anchor = daysFromNow(-70);
      const workspaceId = await meteredWorkspace(100, anchor);
      // A due period: the refused debit must not keep what settling wrote
      await rewindToPeriod(dataSource, workspaceId, anchor, 0);
      const rows = async () => ({
        accounts: await accountsOf(workspaceId),
        grants: await grantsOf(workspaceId),
        transactions: await transactionsOf(workspaceId),
      });
      const before = await rows();

      await dataSource.transaction(async (manager) => {
        await expect(
          credits.debit(manager, debitInput(workspaceId, 101)),
        ).rejects.toBeInstanceOf(InsufficientCreditsError);
        // The outer transaction is still usable
        await manager.query('SELECT 1');
      });

      expect(await rows()).toEqual(before);
    });

    it('leaves nothing behind when the caller rolls back a debit', async () => {
      const workspaceId = await meteredWorkspace(100);
      const rollback = new Error('rollback');

      await expect(
        dataSource.transaction(async (manager) => {
          await credits.debit(manager, debitInput(workspaceId, 60));
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      expect(await transactionsOf(workspaceId, 'debit')).toHaveLength(0);
      expect((await grantsOf(workspaceId))[0].remaining).toBe(100);
    });

    it('writes nothing for an unmetered workspace', async () => {
      const workspaceId = await newWorkspace();

      expect(await debit(debitInput(workspaceId, 10))).toEqual({ metered: false });

      expect(await accountsOf(workspaceId)).toHaveLength(0);
      expect(await transactionsOf(workspaceId)).toHaveLength(0);
    });

    it('posts the pending requests only when short, then reads again', async () => {
      const workspaceId = await meteredWorkspace(10);
      const post = jest
        .spyOn(poster, 'postPending')
        .mockImplementation(async (manager, locked) => {
          await seedGrant(manager, locked.account.workspaceId, { amount: 15 });
        });

      await debit(debitInput(workspaceId, 10));
      expect(post).not.toHaveBeenCalled();

      await debit(debitInput(workspaceId, 12));

      expect(post).toHaveBeenCalledTimes(1);
      expect(await available(workspaceId)).toBe(3);
    });

    it('reads the time after getting the lock, not at the start of the transaction', async () => {
      const workspaceId = await meteredWorkspace();
      const grantId = await seedGrant(dataSource, workspaceId, { amount: 10 });
      const holder = dataSource.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      try {
        await holder.query(
          `SELECT 1 FROM ee_workspace_credits WHERE "workspaceId" = $1 FOR NO KEY UPDATE`,
          [workspaceId],
        );
        const waiting = debit(debitInput(workspaceId, 10));
        const refused = expect(waiting).rejects.toBeInstanceOf(InsufficientCreditsError);
        await waitForLockWait();
        // The grant expires while the debit, already begun, is still waiting
        await holder.query(
          `UPDATE ee_workspace_credit_grants SET "expiresAt" = clock_timestamp()
            WHERE id = $1`,
          [grantId],
        );
        await holder.query('SELECT pg_sleep(0.05)');
        await holder.commitTransaction();
        await refused;
      } finally {
        if (holder.isTransactionActive) await holder.rollbackTransaction();
        await holder.release();
      }
    });

    async function waitForLockWait(): Promise<void> {
      for (let attempt = 0; attempt < 200; attempt++) {
        const [{ waiting }] = await dataSource.query<{ waiting: number }[]>(
          `SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%ee_workspace_credits%'`,
        );
        if (waiting > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('the debit never waited for the lock');
    }
  });

  describe('listTransactions and getTransaction', () => {
    const ids = (page: CreditTransactionPage) => page.data.map((row) => row.id);
    const newestFirst = async (workspaceId: string) =>
      (await transactionsOf(workspaceId)).map((row) => row.id).reverse();

    /** A grant, three debits and a posted refund of the first debit. */
    const history = async () => {
      const workspaceId = await meteredWorkspace(100);
      const debits: string[] = [];
      for (const amount of [10, 20, 30]) {
        const result = await debit(debitInput(workspaceId, amount));
        if (result.metered) debits.push(result.transaction.id);
      }
      const refund = await dataSource.transaction((manager) =>
        credits.requestRefund(manager, {
          workspaceId,
          sourceTransactionId: debits[0],
          amount: 5,
          idempotencyKey: randomUUID(),
          reason: 'job failed',
          actorId: null,
        }),
      );
      await credits.applyNow(workspaceId);
      return { workspaceId, debits, refundId: refund?.id ?? '' };
    };

    it('pages newest first without repeats or gaps while rows are added', async () => {
      const { workspaceId } = await history();
      await debit(debitInput(workspaceId, 1));
      const expected = await newestFirst(workspaceId);
      const seen: string[] = [];
      let cursor: string | undefined;

      do {
        const page = await credits.listTransactions(workspaceId, { limit: 2, cursor });
        seen.push(...ids(page));
        cursor = page.nextCursor ?? undefined;
        await debit(debitInput(workspaceId, 1));
      } while (cursor);

      expect(expected).toHaveLength(6);
      expect(seen).toEqual(expected);
    });

    it('returns one page of 50 by default, and no cursor on the last one', async () => {
      const workspaceId = await meteredWorkspace(100);
      for (let i = 0; i < 49; i++) await debit(debitInput(workspaceId, 1));

      expect((await credits.listTransactions(workspaceId, {})).nextCursor).toBeNull();
      await debit(debitInput(workspaceId, 1));

      const first = await credits.listTransactions(workspaceId, {});
      expect(first.data).toHaveLength(50);
      const rest = await credits.listTransactions(workspaceId, {
        cursor: first.nextCursor ?? '',
      });
      expect(rest.data.map((row) => row.type)).toEqual(['grant']);
      expect(rest.nextCursor).toBeNull();
    });

    it('filters by type, status and time', async () => {
      const { workspaceId, debits, refundId } = await history();
      const waiting = await dataSource.transaction((manager) =>
        credits.requestGrant(manager, {
          workspaceId,
          amount: 1,
          category: 'bonus',
          expiresInDays: 1,
          idempotencyKey: randomUUID(),
          reason: 'e2e',
          actorId: null,
        }),
      );
      const all = (await credits.listTransactions(workspaceId, {})).data;

      expect(ids(await credits.listTransactions(workspaceId, { type: 'debit' }))).toEqual(
        [...debits].reverse(),
      );
      expect(ids(await credits.listTransactions(workspaceId, { status: 'pending' }))).toEqual(
        [waiting?.id],
      );
      expect(
        ids(await credits.listTransactions(workspaceId, { type: 'refund', status: 'posted' })),
      ).toEqual([refundId]);
      const middle = all[2].createdAt;
      expect(
        ids(await credits.listTransactions(workspaceId, { from: middle, to: middle })),
      ).toEqual(all.filter((row) => row.createdAt.getTime() === middle.getTime()).map((r) => r.id));
      expect(
        ids(await credits.listTransactions(workspaceId, { from: daysFromNow(1) })),
      ).toEqual([]);
      expect(
        ids(await credits.listTransactions(workspaceId, { to: daysFromNow(-1) })),
      ).toEqual([]);
    });

    it('refuses a cursor it did not issue', async () => {
      const workspaceId = await meteredWorkspace(100);

      for (const cursor of ['', '1', 'bm9wZQ', "1' OR 1=1"]) {
        await expect(
          credits.listTransactions(workspaceId, { cursor }),
        ).rejects.toBeInstanceOf(InvalidInputError);
      }
    });

    it('shows the allocations and the source of a transaction', async () => {
      const { workspaceId, debits, refundId } = await history();
      const [grant] = await grantsOf(workspaceId);

      const refund = await credits.getTransaction(workspaceId, refundId);
      const taken = await credits.getTransaction(workspaceId, debits[1]);
      const [listed] = (await credits.listTransactions(workspaceId, { type: 'refund' })).data;

      expect(refund).toEqual({ ...listed, allocations: [{ grantId: grant.id, amount: 5 }] });
      expect(refund.sourceTransactionId).toBe(debits[0]);
      expect(taken.allocations).toEqual([{ grantId: grant.id, amount: -20 }]);
      expect(Object.keys(listed)).not.toContain('seq');
    });

    it('does not find the transaction of another workspace', async () => {
      const { refundId } = await history();
      const other = await meteredWorkspace(100);

      for (const id of [refundId, randomUUID()]) {
        await expect(credits.getTransaction(other, id)).rejects.toBeInstanceOf(NotFoundError);
      }
      expect((await credits.listTransactions(other, {})).data).toHaveLength(1);
    });
  });

  describe('the balance limit at a reset', () => {
    const billion = 1_000_000_000;
    const limit = 2 * billion;

    /** A plan of a billion whose period is over, next to `bonus` credits. */
    const dueReset = async (bonus: number[]) => {
      const anchor = daysFromNow(-70);
      const workspaceId = await meteredWorkspace(billion, anchor);
      const current = periodAt(anchor, new Date());
      await rewindToPeriod(dataSource, workspaceId, anchor, current.index - 1);
      const bonusIds: string[] = [];
      for (const amount of bonus) {
        bonusIds.push(await seedGrant(dataSource, workspaceId, { amount }));
      }
      return { workspaceId, bonusIds };
    };

    const livePlan = async (workspaceId: string) =>
      (await grantsOf(workspaceId))
        .filter((grant) => grant.category === 'plan' && grant.expiresAt > new Date())
        .map((grant) => grant.amount);

    it.each([
      ['nothing', [billion, billion], []],
      ['half a billion', [billion, billion / 2], [billion / 2]],
    ])('grants %s of the plan when that is all there is room for', async (_case, bonus, plan) => {
      const { workspaceId } = await dueReset(bonus);

      expect(await credits.getBalance(workspaceId)).toMatchObject({ available: limit });
      await debit(debitInput(workspaceId, 1));

      expect(await livePlan(workspaceId)).toEqual(plan);
      expect(await credits.getBalance(workspaceId)).toMatchObject({ available: limit - 1 });
    });

    it('still revokes a grant', async () => {
      const { workspaceId, bonusIds } = await dueReset([billion, billion]);

      const { balance } = await credits.revokeGrant({
        workspaceId,
        grantId: bonusIds[0],
        actorId: null,
      });

      expect(balance).toMatchObject({ available: billion });
    });
  });

  it('indexes what the plans and the sweep look up', async () => {
    const found = await dataSource.query<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes
        WHERE indexname IN ('IDX_ee_wp_owner', 'IDX_ee_wc_period_end') ORDER BY indexname`,
    );

    expect(found.map((row) => row.indexname)).toEqual([
      'IDX_ee_wc_period_end',
      'IDX_ee_wp_owner',
    ]);
  });

  describe('revokeGrant', () => {
    it('takes back the unused part once, and the grant is never spent again', async () => {
      const workspaceId = await meteredWorkspace();
      const bonus = await seedGrant(dataSource, workspaceId, {
        amount: 100,
        expiresAt: daysFromNow(10),
      });
      const kept = await seedGrant(dataSource, workspaceId, {
        amount: 40,
        expiresAt: daysFromNow(20),
      });
      await debit(debitInput(workspaceId, 30));
      const input = { workspaceId, grantId: bonus, reason: 'granted by mistake', actorId: null };

      const first = await credits.revokeGrant(input);
      const again = await credits.revokeGrant(input);

      expect(first.balance).toMatchObject({ metered: true, available: 40 });
      expect(first.creditsRevoked).toBe(70);
      expect(again).toEqual({ balance: first.balance, creditsRevoked: 0 });
      const [grant] = await grantsOf(workspaceId);
      expect(grant.remaining).toBe(0);
      expect(grant.revokedAt).toBeInstanceOf(Date);
      const revocations = await transactionsOf(workspaceId, 'revoke');
      expect(revocations).toHaveLength(1);
      expect(revocations[0]).toMatchObject({
        amount: -70,
        balanceAfter: 40,
        status: 'posted',
      });
      expect(await allocationsOf(revocations[0].id)).toEqual([{ grantId: bonus, amount: -70 }]);

      await expect(debit(debitInput(workspaceId, 41))).rejects.toBeInstanceOf(
        InsufficientCreditsError,
      );
      await debit(debitInput(workspaceId, 40));
      expect((await grantsOf(workspaceId)).find((row) => row.id === kept)?.remaining).toBe(0);
    });

    it('takes nothing from an expired grant', async () => {
      const workspaceId = await meteredWorkspace();
      const grantId = await seedGrant(dataSource, workspaceId, {
        amount: 25,
        startsAt: daysFromNow(-10),
        expiresAt: daysFromNow(-1),
      });

      const { creditsRevoked } = await credits.revokeGrant({
        workspaceId,
        grantId,
        actorId: null,
      });

      expect(creditsRevoked).toBe(0);
    });

    it('writes one revocation under concurrent calls', async () => {
      const workspaceId = await meteredWorkspace();
      const grantId = await seedGrant(dataSource, workspaceId, { amount: 25 });

      await Promise.all(
        Array.from({ length: 10 }, () =>
          credits.revokeGrant({ workspaceId, grantId, actorId: null }),
        ),
      );

      expect(await transactionsOf(workspaceId, 'revoke')).toHaveLength(1);
    });

    it('does not find the grant of another workspace', async () => {
      const owner = await meteredWorkspace(100);
      const other = await meteredWorkspace(100);
      const [grant] = await grantsOf(owner);

      for (const workspaceId of [other, await newWorkspace()]) {
        await expect(
          credits.revokeGrant({ workspaceId, grantId: grant.id, actorId: null }),
        ).rejects.toBeInstanceOf(NotFoundError);
      }
      expect((await grantsOf(owner))[0]).toMatchObject({ remaining: 100, revokedAt: null });
    });
  });
});
