// First: turns control plane mode on before AppModule is imported
import {
  brokenInvariants,
  creditBooks,
  daysFromNow,
  MS_PER_DAY,
  removeControlPlaneMode,
  rewindToPeriod,
  seedGrant,
  waitFor,
} from './helpers/credits';

import { InvalidInputError } from '@/common/errors/domain.errors';
import { CreditApplierService } from '@/ee/workspace-credits/credit-applier.service';
import { CreditLedgerService } from '@/ee/workspace-credits/credit-ledger.service';
import { periodAt } from '@/ee/workspace-credits/domain/credit-period';
import { WORKSPACE_CREDITS_CHANGED_EVENT } from '@/ee/workspace-credits/workspace-credits.events';
import { WorkspaceCreditsCrons } from '@/ee/workspace-credits/workspace-credits.crons';
import { WorkspaceCreditsProcessor } from '@/ee/workspace-credits/workspace-credits.processor';
import { WorkspaceCreditsQueue } from '@/ee/workspace-credits/workspace-credits.queue';
import { InsufficientCreditsError } from '@/modules/workspace-credits/workspace-credits.errors';
import {
  WORKSPACE_CREDITS_PORT,
  type DebitResult,
  type GrantInput,
  type RefundInput,
  type WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type GrantOverrides = Partial<
  Pick<GrantInput, 'amount' | 'category' | 'startsAt' | 'idempotencyKey' | 'reason'>
>;

describe('workspace credits: outbox, queue and crons (e2e)', () => {
  let testApp: TestApp;
  let dataSource: DataSource;
  let credits: WorkspaceCreditsPort;
  let ledger: CreditLedgerService;
  let applier: CreditApplierService;
  let processor: WorkspaceCreditsProcessor;
  let queue: WorkspaceCreditsQueue;
  let crons: WorkspaceCreditsCrons;
  let events: EventEmitter2;
  let books: ReturnType<typeof creditBooks>;

  beforeAll(async () => {
    testApp = await createTestApp();
    dataSource = testApp.dataSource;
    const get = <T>(token: abstract new (...args: never[]) => T): T =>
      testApp.app.get<T>(token, { strict: false });
    credits = testApp.app.get<WorkspaceCreditsPort>(WORKSPACE_CREDITS_PORT, { strict: false });
    ledger = get(CreditLedgerService);
    applier = get(CreditApplierService);
    processor = get(WorkspaceCreditsProcessor);
    queue = get(WorkspaceCreditsQueue);
    crons = get(WorkspaceCreditsCrons);
    events = get(EventEmitter2);
    books = creditBooks(testApp);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    expect(await brokenInvariants(dataSource, books.workspaceIds)).toEqual({
      b1: [],
      b2: [],
    });
  });

  afterAll(async () => {
    if (!testApp) return;
    await books.cleanup();
    await removeControlPlaneMode(dataSource);
    await closeTestApp(testApp.app);
    expect(queue.isRunning).toBe(false);
  });

  const setAllowance = (
    workspaceId: string,
    monthlyAllowance: number | null,
    periodAnchor?: Date,
  ) => credits.setAllowance({ workspaceId, monthlyAllowance, periodAnchor, actorId: null });

  const metered = async (monthlyAllowance = 0, anchor?: Date) => {
    const workspaceId = await books.newWorkspace();
    await setAllowance(workspaceId, monthlyAllowance, anchor);
    return workspaceId;
  };

  const available = async (workspaceId: string): Promise<number> => {
    const balance = await credits.getBalance(workspaceId);
    if (!balance.metered) throw new Error('expected a metered workspace');
    return balance.available;
  };

  const grantInput = (workspaceId: string, overrides: GrantOverrides = {}): GrantInput => ({
    workspaceId,
    amount: 100,
    category: 'bonus',
    expiresInDays: 30,
    idempotencyKey: randomUUID(),
    reason: 'e2e grant',
    actorId: null,
    ...overrides,
  });

  const refundInput = (
    workspaceId: string,
    sourceTransactionId: string,
    amount: number,
    idempotencyKey: string = randomUUID(),
  ): RefundInput => ({
    workspaceId,
    sourceTransactionId,
    amount,
    idempotencyKey,
    reason: 'e2e refund',
    actorId: null,
  });

  const request = (input: GrantInput) =>
    dataSource.transaction((manager) => credits.requestGrant(manager, input));

  const requested = async (input: GrantInput) => {
    const transaction = await request(input);
    if (!transaction) throw new Error('expected a metered workspace');
    return transaction;
  };

  const requestRefund = (input: RefundInput) =>
    dataSource.transaction((manager) => credits.requestRefund(manager, input));

  const refunded = async (input: RefundInput) => {
    const transaction = await requestRefund(input);
    if (!transaction) throw new Error('expected a metered workspace');
    return transaction;
  };

  const debit = (workspaceId: string, amount: number): Promise<DebitResult> =>
    dataSource.transaction((manager) =>
      credits.debit(manager, {
        workspaceId,
        amount,
        idempotencyKey: randomUUID(),
        reason: 'e2e debit',
      }),
    );

  const debited = async (workspaceId: string, amount: number): Promise<string> => {
    const result = await debit(workspaceId, amount);
    if (!result.metered) throw new Error('expected a metered workspace');
    return result.transaction.id;
  };

  const statusOf = async (id: string) => {
    const { status, rejectReason } = await books.transaction(id);
    return { status, rejectReason };
  };
  const posted = { status: 'posted', rejectReason: null };
  const pending = { status: 'pending', rejectReason: null };
  const rejected = (rejectReason: string) => ({ status: 'rejected', rejectReason });

  /** A, 30 credits expiring first, and B, 100; a debit of 50 takes 30 and 20. */
  const debitOverTwoGrants = async () => {
    const workspaceId = await metered();
    const a = await seedGrant(dataSource, workspaceId, {
      amount: 30,
      expiresAt: daysFromNow(10),
    });
    const b = await seedGrant(dataSource, workspaceId, {
      amount: 100,
      expiresAt: daysFromNow(20),
    });
    const debitId = await debited(workspaceId, 50);
    const remaining = async () => {
      const grants = await books.grantsOf(workspaceId);
      return [a, b].map((id) => grants.find((grant) => grant.id === id)?.remaining);
    };
    return { workspaceId, a, b, debitId, remaining };
  };

  describe('requestGrant and requestRefund', () => {
    it('records a pending row in the transaction of the caller, without the lock', async () => {
      const workspaceId = await metered();
      const holder = dataSource.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      try {
        await holder.query(
          `SELECT 1 FROM ee_workspace_credits WHERE "workspaceId" = $1 FOR NO KEY UPDATE`,
          [workspaceId],
        );

        const transaction = await requested(grantInput(workspaceId, { idempotencyKey: 'k' }));

        expect(transaction).toMatchObject({
          type: 'grant',
          status: 'pending',
          amount: 100,
          balanceAfter: null,
          idempotencyKey: 'k',
          grantCategory: 'bonus',
          reason: 'e2e grant',
          postedAt: null,
        });
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }
      expect(await books.grantsOf(workspaceId)).toHaveLength(0);
      expect(await available(workspaceId)).toBe(0);
    });

    it('leaves nothing when the caller rolls back', async () => {
      const workspaceId = await metered();
      const rollback = new Error('rollback');

      await expect(
        dataSource.transaction(async (manager) => {
          await credits.requestGrant(manager, grantInput(workspaceId));
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      expect(await books.transactionsOf(workspaceId)).toHaveLength(0);
    });

    it('stores expiresInDays as an absolute instant of the database clock', async () => {
      const workspaceId = await metered();

      const transaction = await requested({
        ...grantInput(workspaceId),
        expiresInDays: 180,
      } as GrantInput);

      const { grantStartsAt, grantExpiresAt, createdAt } = transaction;
      expect(grantStartsAt).toEqual(createdAt);
      expect(grantExpiresAt?.getTime()).toBe(createdAt.getTime() + 180 * MS_PER_DAY);
    });

    it('returns null and writes nothing while the workspace is not metered', async () => {
      const unknown = await books.newWorkspace();
      const stopped = await metered(100);
      await setAllowance(stopped, null);

      for (const workspaceId of [unknown, stopped]) {
        const before = await books.transactionsOf(workspaceId);

        expect(await request(grantInput(workspaceId))).toBeNull();
        expect(await requestRefund(refundInput(workspaceId, randomUUID(), 1))).toBeNull();
        expect(await books.transactionsOf(workspaceId)).toEqual(before);
      }
    });

    it('answers a relative request sent twice at once with one equal row', async () => {
      const workspaceId = await metered();
      const input = grantInput(workspaceId);

      const answers = await Promise.all(
        Array.from({ length: 10 }, async (_, i) => {
          await sleep(i * 3);
          return requested(input);
        }),
      );

      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(await books.transactionsOf(workspaceId)).toHaveLength(1);
    });

    it('answers a relative retry with the first transaction, also once posted', async () => {
      const workspaceId = await metered();
      const input = grantInput(workspaceId);
      const first = await requested(input);
      await sleep(20);
      expect(await requested(input)).toEqual(first);
      await credits.applyNow(workspaceId);
      await sleep(20);

      const again = await requested(input);
      const andAgain = await requested(input);

      expect(again).toEqual(andAgain);
      expect(again).toMatchObject({
        id: first.id,
        status: 'posted',
        grantStartsAt: first.grantStartsAt,
        grantExpiresAt: first.grantExpiresAt,
      });
      await credits.applyNow(workspaceId);
      expect(await books.grantsOf(workspaceId)).toHaveLength(1);
      expect(await available(workspaceId)).toBe(100);
    });

    it('refuses a key sent again with other data', async () => {
      const workspaceId = await metered(100);
      const startsAt = daysFromNow(-1);
      const expiresAt = daysFromNow(30);
      const base = grantInput(workspaceId, { idempotencyKey: 'key' });
      const explicit: GrantInput = {
        ...grantInput(workspaceId, { idempotencyKey: 'explicit', startsAt }),
        expiresInDays: undefined,
        expiresAt,
      };
      await requested(base);
      await requested(explicit);
      const debitId = await debited(workspaceId, 1);
      const [{ idempotencyKey: debitKey }] = await books.transactionsOf(workspaceId, 'debit');

      // The same instants sent again are the same data
      await requested(explicit);
      for (const changed of [
        { ...base, amount: 101 },
        { ...base, category: 'plan' },
        { ...base, expiresInDays: 31 },
        { ...base, startsAt: daysFromNow(-2) },
        { ...explicit, startsAt: new Date(startsAt.getTime() + 1) },
        { ...explicit, expiresAt: new Date(expiresAt.getTime() + 1) },
        { ...base, idempotencyKey: debitKey },
      ] as GrantInput[]) {
        await expect(request(changed)).rejects.toBeInstanceOf(InvalidInputError);
      }

      const source = debitId;
      await refunded(refundInput(workspaceId, source, 1, 'refund'));
      await refunded(refundInput(workspaceId, source.toUpperCase(), 1, 'refund'));
      for (const changed of [
        refundInput(workspaceId, source, 2, 'refund'),
        refundInput(workspaceId, randomUUID(), 1, 'refund'),
        refundInput(workspaceId, source, 100, 'key'),
      ]) {
        await expect(requestRefund(changed)).rejects.toBeInstanceOf(InvalidInputError);
      }
      expect(await books.transactionsOf(workspaceId, 'refund')).toHaveLength(1);
    });

    it('refuses a bad amount, key or window before writing', async () => {
      const workspaceId = await metered();

      for (const input of [
        grantInput(workspaceId, { amount: 0 }),
        grantInput(workspaceId, { idempotencyKey: '' }),
        { ...grantInput(workspaceId), expiresInDays: -1 } as GrantInput,
      ]) {
        await expect(request(input)).rejects.toBeInstanceOf(InvalidInputError);
      }
      await expect(
        requestRefund(refundInput(workspaceId, randomUUID(), 1.5)),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(await books.transactionsOf(workspaceId)).toHaveLength(0);
    });
  });

  describe('applyPending', () => {
    it('creates one grant when the job runs twice', async () => {
      const workspaceId = await metered();
      const { id } = await requested(grantInput(workspaceId));

      await processor.process({ data: { workspaceId } });
      await processor.process({ data: { workspaceId } });

      expect(await statusOf(id)).toEqual(posted);
      expect(await books.grantsOf(workspaceId)).toHaveLength(1);
      expect((await books.transaction(id)).balanceAfter).toBe(100);
    });

    it('creates one grant under five concurrent runs, which never wait for the lock', async () => {
      const workspaceId = await metered();
      await requested(grantInput(workspaceId));

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => applier.applyPending(workspaceId)),
      );

      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toMatchObject({ driverError: { code: '55P03' } });
        }
      }
      expect(await books.grantsOf(workspaceId)).toHaveLength(1);
    });

    it('fails on a held lock in the queue, and waits for it in applyNow', async () => {
      const workspaceId = await metered();
      const { id } = await requested(grantInput(workspaceId));
      const holder = dataSource.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      let now: Promise<unknown>;
      try {
        await holder.query(
          `SELECT 1 FROM ee_workspace_credits WHERE "workspaceId" = $1 FOR NO KEY UPDATE`,
          [workspaceId],
        );
        await expect(applier.applyPending(workspaceId)).rejects.toMatchObject({
          driverError: { code: '55P03' },
        });
        now = credits.applyNow(workspaceId);
        await sleep(100);
        expect(await statusOf(id)).toEqual(pending);
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }

      expect(await now).toMatchObject({ metered: true, available: 100 });
    });

    it('keeps the expiry fixed at request time', async () => {
      const workspaceId = await metered();
      const { grantExpiresAt, id } = await requested(grantInput(workspaceId));
      await sleep(30);

      await credits.applyNow(workspaceId);

      const [grant] = await books.grantsOf(workspaceId);
      expect(grant.expiresAt).toEqual(grantExpiresAt);
      expect((await books.transaction(id)).postedAt?.getTime()).toBeGreaterThan(
        grant.startsAt.getTime(),
      );
    });

    it('does not count a grant that starts later in the balance after it', async () => {
      const workspaceId = await metered();
      const { id } = await requested(
        grantInput(workspaceId, { startsAt: daysFromNow(1) }),
      );

      await credits.applyNow(workspaceId);

      expect((await books.transaction(id)).balanceAfter).toBe(0);
      expect(await available(workspaceId)).toBe(0);
    });

    it('rejects what can no longer be granted, without blocking the rest', async () => {
      const workspaceId = await metered();
      const late = await requested({
        ...grantInput(workspaceId, { startsAt: daysFromNow(-10) }),
        expiresInDays: undefined,
        expiresAt: daysFromNow(-1),
      });
      const big = await requested(grantInput(workspaceId, { amount: 1_000_000_000 }));
      const bigger = await requested(grantInput(workspaceId, { amount: 1_000_000_000 }));
      const overflow = await requested(grantInput(workspaceId, { amount: 1 }));
      const unknownSource = await refunded(refundInput(workspaceId, randomUUID(), 1));

      await credits.applyNow(workspaceId);

      expect(await statusOf(late.id)).toEqual(rejected('expired-before-posting'));
      expect(await statusOf(big.id)).toEqual(posted);
      expect(await statusOf(bigger.id)).toEqual(posted);
      expect(await statusOf(overflow.id)).toEqual(rejected('balance-limit'));
      expect(await statusOf(unknownSource.id)).toEqual(rejected('invalid-source'));
      expect(await available(workspaceId)).toBe(2_000_000_000);
    });

    it('rejects requests of a workspace that stopped being metered', async () => {
      const workspaceId = await metered(100);
      const debitId = await debited(workspaceId, 10);
      const grant = await requested(grantInput(workspaceId));
      const refund = await refunded(refundInput(workspaceId, debitId, 10));
      await setAllowance(workspaceId, null);

      await applier.applyPending(workspaceId);

      expect(await statusOf(grant.id)).toEqual(rejected('not-metered'));
      expect(await statusOf(refund.id)).toEqual(rejected('not-metered'));
    });

    it('rejects requests left behind by a deleted account', async () => {
      const workspaceId = await metered();
      const { id } = await requested(grantInput(workspaceId));
      await dataSource.query(`DELETE FROM ee_workspace_credits WHERE "workspaceId" = $1`, [
        workspaceId,
      ]);

      await applier.applyPending(workspaceId);

      expect(await statusOf(id)).toEqual(rejected('not-metered'));
    });

    it('posts a backlog larger than one batch', async () => {
      const workspaceId = await metered();
      for (let i = 0; i < 450; i++) {
        await requested(grantInput(workspaceId, { amount: 1 }));
      }

      await applier.applyPending(workspaceId);

      expect(await available(workspaceId)).toBe(450);
      const rows = await books.transactionsOf(workspaceId);
      expect(rows.every((row) => row.status === 'posted')).toBe(true);
    });

    it('announces a change after the commit only', async () => {
      const workspaceId = await metered();
      const seen: Promise<string>[] = [];
      const listener = (event: { workspaceId: string }) => {
        if (event.workspaceId !== workspaceId) return;
        // Another connection: it sees committed rows only
        seen.push(books.transactionsOf(workspaceId).then((rows) => rows[0].status));
      };
      events.on(WORKSPACE_CREDITS_CHANGED_EVENT, listener);
      try {
        await applier.applyPending(workspaceId);
        expect(seen).toHaveLength(0);

        await requested(grantInput(workspaceId));
        jest.spyOn(ledger, 'createGrant').mockRejectedValueOnce(new Error('boom'));
        await expect(applier.applyPending(workspaceId)).rejects.toThrow('boom');
        expect(seen).toHaveLength(0);

        await applier.applyPending(workspaceId);
        expect(await Promise.all(seen)).toEqual(['posted']);
      } finally {
        events.off(WORKSPACE_CREDITS_CHANGED_EVENT, listener);
      }
    });
  });

  describe('refunds', () => {
    it('gives credits back to the latest expiry first and never more than taken', async () => {
      const { workspaceId, debitId, remaining } = await debitOverTwoGrants();

      const first = await refunded(refundInput(workspaceId, debitId, 10));
      await credits.applyNow(workspaceId);
      expect(await remaining()).toEqual([0, 90]);

      const second = await refunded(refundInput(workspaceId, debitId, 30));
      const third = await refunded(refundInput(workspaceId, debitId, 11));
      await credits.applyNow(workspaceId);

      expect(await statusOf(first.id)).toEqual(posted);
      expect(await statusOf(second.id)).toEqual(posted);
      expect(await statusOf(third.id)).toEqual(rejected('exceeds-debit'));
      expect(await remaining()).toEqual([20, 100]);
      expect((await books.transaction(second.id)).balanceAfter).toBe(120);
    });

    it('rejects a refund that would take the balance past the limit', async () => {
      const workspaceId = await metered();
      const billion = 1_000_000_000;
      for (const days of [10, 20]) {
        await seedGrant(dataSource, workspaceId, {
          amount: billion,
          expiresAt: daysFromNow(days),
        });
      }
      const debitId = await debited(workspaceId, billion);
      const grant = await requested(grantInput(workspaceId, { amount: billion }));
      const refund = await refunded(refundInput(workspaceId, debitId, billion));

      await credits.applyNow(workspaceId);

      expect(await statusOf(grant.id)).toEqual(posted);
      expect(await statusOf(refund.id)).toEqual(rejected('balance-limit'));
      expect(await available(workspaceId)).toBe(2 * billion);
    });

    it('counts grants that have not started against the refund limit', async () => {
      const workspaceId = await metered();
      const billion = 1_000_000_000;
      for (const days of [10, 20]) {
        await seedGrant(dataSource, workspaceId, {
          amount: billion,
          expiresAt: daysFromNow(days),
        });
      }
      const debitId = await debited(workspaceId, billion);
      const later = await requested(
        grantInput(workspaceId, { amount: billion, startsAt: daysFromNow(5) }),
      );
      const refund = await refunded(refundInput(workspaceId, debitId, billion));

      await credits.applyNow(workspaceId);

      expect(await statusOf(later.id)).toEqual(posted);
      expect(await statusOf(refund.id)).toEqual(rejected('balance-limit'));
      expect(await available(workspaceId)).toBe(billion);
    });

    it('records the share of an expired grant and closes it again', async () => {
      const { workspaceId, a, debitId, remaining } = await debitOverTwoGrants();
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET "startsAt" = $2, "expiresAt" = $3 WHERE id = $1`,
        [a, daysFromNow(-10), daysFromNow(-1)],
      );
      const before = await available(workspaceId);

      const { id } = await refunded(refundInput(workspaceId, debitId, 50));
      await credits.applyNow(workspaceId);

      expect(await statusOf(id)).toEqual(posted);
      expect(await remaining()).toEqual([0, 100]);
      expect(await available(workspaceId)).toBe(before + 20);
      const [refund, expire] = (await books.transactionsOf(workspaceId)).slice(-2);
      expect(refund).toMatchObject({ type: 'refund', amount: 50, balanceAfter: before + 20 });
      expect(expire).toMatchObject({ type: 'expire', amount: -30, balanceAfter: before + 20 });
    });

    it('does not raise the balance through a revoked grant', async () => {
      const { workspaceId, b, debitId, remaining } = await debitOverTwoGrants();
      await credits.revokeGrant({ workspaceId, grantId: b, actorId: null });
      const before = await available(workspaceId);

      await refunded(refundInput(workspaceId, debitId, 20));
      await credits.applyNow(workspaceId);

      expect(await available(workspaceId)).toBe(before);
      expect(await remaining()).toEqual([0, 0]);
      const last = (await books.transactionsOf(workspaceId)).at(-1);
      expect(last).toMatchObject({ type: 'revoke', amount: -20 });
    });

    it('never refunds more than the debit across concurrent requests', async () => {
      const { workspaceId, debitId, remaining } = await debitOverTwoGrants();

      const ids = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const { id } = await refunded(refundInput(workspaceId, debitId, 10));
          await credits.applyNow(workspaceId);
          return id;
        }),
      );

      const outcomes = await Promise.all(ids.map(statusOf));
      expect(outcomes.filter((row) => row.status === 'posted')).toHaveLength(5);
      expect(
        outcomes.filter((row) => row.rejectReason === 'exceeds-debit'),
      ).toHaveLength(5);
      expect(await remaining()).toEqual([30, 100]);
    });

    it('accepts only a posted debit of the same workspace as the source', async () => {
      const { debitId: foreignDebit } = await debitOverTwoGrants();
      const workspaceId = await metered(100);
      const [grant] = await books.transactionsOf(workspaceId, 'grant');
      const waiting = await requested(grantInput(workspaceId));

      const ids: string[] = [];
      for (const source of [foreignDebit, grant.id, waiting.id, randomUUID()]) {
        ids.push((await refunded(refundInput(workspaceId, source, 1))).id);
      }
      await credits.applyNow(workspaceId);

      for (const id of ids) expect(await statusOf(id)).toEqual(rejected('invalid-source'));
      expect(await available(workspaceId)).toBe(200);
    });
  });

  describe('a short debit', () => {
    it('posts a waiting refund in its own transaction', async () => {
      const workspaceId = await metered(100);
      const debitId = await debited(workspaceId, 100);
      const { id } = await refunded(refundInput(workspaceId, debitId, 40));

      await debit(workspaceId, 40);

      expect(await statusOf(id)).toEqual(posted);
      expect(await available(workspaceId)).toBe(0);
    });

    it('sees everything that is waiting, not only the first batch', async () => {
      const workspaceId = await metered();
      for (let i = 0; i < 250; i++) {
        await requested(grantInput(workspaceId, { amount: 1 }));
      }

      await debit(workspaceId, 250);

      expect(await available(workspaceId)).toBe(0);
      const rows = await books.transactionsOf(workspaceId, 'grant');
      expect(rows.every((row) => row.status === 'posted')).toBe(true);
    });

    it('leaves the requests waiting when it still cannot pay', async () => {
      const workspaceId = await metered();
      const { id } = await requested(grantInput(workspaceId));

      await expect(debit(workspaceId, 101)).rejects.toBeInstanceOf(InsufficientCreditsError);

      expect(await statusOf(id)).toEqual(pending);
      expect(await books.grantsOf(workspaceId)).toHaveLength(0);
    });
  });

  describe('publish', () => {
    it('gets the waiting requests posted by the worker', async () => {
      const workspaceId = await metered();
      const { id } = await requested(grantInput(workspaceId));

      credits.publish(workspaceId);

      await waitFor(async () => (await statusOf(id)).status === 'posted');
    });

    it('never loses a request committed while its job is running', async () => {
      const workspaceId = await metered();
      const run = applier.applyPending.bind(applier);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let runs = 0;
      jest.spyOn(applier, 'applyPending').mockImplementation(async (id, options) => {
        await run(id, options);
        if (id !== workspaceId) return;
        runs += 1;
        // The first job has posted all it will ever see, and is still active
        if (runs === 1) await gate;
      });

      await requested(grantInput(workspaceId));
      credits.publish(workspaceId);
      await waitFor(() => runs === 1);
      const late = await requested(grantInput(workspaceId));
      for (let i = 0; i < 5; i++) credits.publish(workspaceId);
      await sleep(200);
      expect(await statusOf(late.id)).toEqual(pending);
      release();

      await waitFor(async () => (await statusOf(late.id)).status === 'posted');
      await sleep(200);
      // However often it was published meanwhile, one follow-up job
      expect(runs).toBe(2);
    });

    it('takes 200 interleaved debits, grants and refunds without a deadlock', async () => {
      const workspaces = [await metered(2000), await metered(2000)];
      const sources: string[][] = [[], []];
      for (const [w, workspaceId] of workspaces.entries()) {
        for (let i = 0; i < 10; i++) sources[w].push(await debited(workspaceId, 10));
      }

      const results = await Promise.allSettled(
        Array.from({ length: 200 }, async (_, i) => {
          const w = i % 2;
          const workspaceId = workspaces[w];
          switch (Math.floor(i / 2) % 4) {
            case 0:
              return debit(workspaceId, 25);
            case 1:
              await requested(grantInput(workspaceId, { amount: 7 }));
              return credits.publish(workspaceId);
            case 2:
              await refunded(refundInput(workspaceId, sources[w][i % 10], 4));
              return credits.publish(workspaceId);
            default:
              return i % 3 === 0 ? credits.applyNow(workspaceId) : debit(workspaceId, 90);
          }
        }),
      );

      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(InsufficientCreditsError);
        }
      }
      for (const workspaceId of workspaces) {
        await credits.applyNow(workspaceId);
        const rows = await books.transactionsOf(workspaceId);
        const done = rows.filter((row) => row.status === 'posted');
        // Several refunds name the same debit of 10: only two of 4 fit in it
        for (const row of rows.filter((other) => other.status !== 'posted')) {
          expect(row).toMatchObject({ type: 'refund', rejectReason: 'exceeds-debit' });
        }
        const refundsOf = (source: string) =>
          done.filter((row) => row.type === 'refund' && row.sourceTransactionId === source);
        for (const source of new Set(rows.map((row) => row.sourceTransactionId))) {
          if (source) expect(refundsOf(source).length).toBeLessThanOrEqual(2);
        }
        // Nothing expired: the balance is exactly the history added up
        expect(await available(workspaceId)).toBe(
          done.reduce((sum, row) => sum + row.amount, 0),
        );
      }
    });
  });

  describe('crons', () => {
    const backdate = (id: string, minutes: number) =>
      dataSource.query(
        `UPDATE ee_workspace_credit_transactions
            SET "createdAt" = now() - make_interval(mins => $2) WHERE id = $1`,
        [id, minutes],
      );

    it('publishes again what has been waiting for over a minute', async () => {
      const lost = await metered();
      const fresh = await metered();
      const { id } = await requested(grantInput(lost));
      await requested(grantInput(fresh));
      await backdate(id, 2);
      const publish = jest.spyOn(queue, 'publish');

      await crons.republishPending();

      await waitFor(async () => (await statusOf(id)).status === 'posted');
      expect(publish.mock.calls.map(([workspaceId]) => workspaceId)).toContain(lost);
      expect(publish.mock.calls.map(([workspaceId]) => workspaceId)).not.toContain(fresh);
    });

    /** A workspace whose plan period is over and which has a dead bonus. */
    const stale = async () => {
      const anchor = daysFromNow(-70);
      const workspaceId = await metered(1000, anchor);
      const current = periodAt(anchor, new Date());
      await rewindToPeriod(dataSource, workspaceId, anchor, current.index - 1);
      await seedGrant(dataSource, workspaceId, {
        amount: 40,
        startsAt: daysFromNow(-10),
        expiresAt: daysFromNow(-1),
      });
      return workspaceId;
    };

    it('sweeps expired grants and due periods once', async () => {
      const workspaceId = await stale();
      const zero = await metered();
      await seedGrant(dataSource, zero, {
        amount: 5,
        startsAt: daysFromNow(-10),
        expiresAt: daysFromNow(-1),
      });

      await crons.sweep();

      const expired = await books.transactionsOf(workspaceId, 'expire');
      expect(expired.map((row) => row.amount).sort((a, b) => a - b)).toEqual([-1000, -40]);
      expect(await books.grantsOf(workspaceId)).toHaveLength(3);
      expect(await books.transactionsOf(zero, 'expire')).toHaveLength(1);
      const before = await books.transactionsOf(workspaceId);

      await crons.sweep();

      expect(await books.transactionsOf(workspaceId)).toEqual(before);
    });

    it('sweeps the other workspaces when one fails or is locked', async () => {
      const locked = await stale();
      const broken = await stale();
      const fine = await stale();
      const settle = ledger.settle.bind(ledger);
      jest.spyOn(ledger, 'settle').mockImplementation((manager, account) =>
        account.account.workspaceId === broken
          ? Promise.reject(new Error('broken books'))
          : settle(manager, account),
      );
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const holder = dataSource.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      try {
        await holder.query(
          `SELECT 1 FROM ee_workspace_credits WHERE "workspaceId" = $1 FOR NO KEY UPDATE`,
          [locked],
        );
        await crons.sweep();
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }

      expect(await books.transactionsOf(fine, 'expire')).toHaveLength(2);
      expect(await books.transactionsOf(locked, 'expire')).toHaveLength(0);
      expect(await books.transactionsOf(broken, 'expire')).toHaveLength(0);
      const messages = error.mock.calls.map(([message]) => String(message));
      expect(messages.filter((message) => message.includes(broken))).toHaveLength(1);
      expect(messages.filter((message) => message.includes(locked))).toHaveLength(0);
    });

    it('reports a clean ledger as clean', async () => {
      const workspaceId = await metered(100);
      await requested(grantInput(workspaceId));
      await debit(workspaceId, 10);

      const report = await crons.reconcile();

      const [grant] = await books.grantsOf(workspaceId);
      expect(report?.unbalancedGrants).not.toContain(grant.id);
      expect(report?.crowdedWorkspaces).not.toContain(workspaceId);
    });

    const age = async (workspaceId: string) => {
      await dataSource.query(
        `UPDATE ee_workspace_credit_transactions
            SET "createdAt" = now() - interval '10 days', "postedAt" = now() - interval '10 days'
          WHERE "workspaceId" = $1`,
        [workspaceId],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET "createdAt" = now() - interval '10 days'
          WHERE "workspaceId" = $1`,
        [workspaceId],
      );
    };

    it('reads only open or recently changed books', async () => {
      const workspaceId = await metered();
      const spent = await seedGrant(dataSource, workspaceId, { amount: 100 });
      const debitId = await debited(workspaceId, 100);
      await age(workspaceId);
      const open = await seedGrant(dataSource, workspaceId, { amount: 50 });
      await age(workspaceId);
      const recent = await seedGrant(dataSource, workspaceId, { amount: 10 });
      const [{ transactionId }] = await dataSource.query<{ transactionId: string }[]>(
        `SELECT "transactionId" FROM ee_workspace_credit_grants WHERE id = $1`,
        [recent],
      );
      const spendBy = (amount: number) =>
        dataSource.query(
          `UPDATE ee_workspace_credit_allocations SET amount = $2 WHERE "transactionId" = $1`,
          [debitId, amount],
        );
      const setRemaining = (id: string, remaining: number) =>
        dataSource.query(
          `UPDATE ee_workspace_credit_grants SET remaining = $2 WHERE id = $1`,
          [id, remaining],
        );
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await spendBy(-99);
      await setRemaining(open, 49);
      await setRemaining(recent, 9);

      const report = await crons.reconcile();

      await spendBy(-100);
      await setRemaining(open, 50);
      await setRemaining(recent, 10);
      expect(report?.unbalancedGrants).not.toContain(spent);
      expect(report?.unbalancedTransactions).not.toContain(debitId);
      expect(report?.unbalancedGrants).toEqual(expect.arrayContaining([open, recent]));
      expect(report?.unbalancedTransactions).not.toContain(transactionId);
    });

    it('reaches every page of the books', async () => {
      const workspaceId = await metered();
      let last = '';
      for (let i = 0; i < 501; i++) {
        last = await seedGrant(dataSource, workspaceId, { amount: 2 });
      }
      const [{ transactionId }] = await dataSource.query<{ transactionId: string }[]>(
        `SELECT "transactionId" FROM ee_workspace_credit_grants WHERE id = $1`,
        [last],
      );
      const set = (remaining: number, amount: number) =>
        Promise.all([
          dataSource.query(
            `UPDATE ee_workspace_credit_grants SET remaining = $2 WHERE id = $1`,
            [last, remaining],
          ),
          dataSource.query(
            `UPDATE ee_workspace_credit_transactions SET amount = $2 WHERE id = $1`,
            [transactionId, amount],
          ),
        ]);
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await set(1, 3);

      const report = await crons.reconcile();

      await set(2, 2);
      expect(report?.unbalancedGrants).toContain(last);
      expect(report?.unbalancedTransactions).toContain(transactionId);
    }, 120_000);

    it('reports broken invariants, stale requests and crowded plans', async () => {
      const workspaceId = await metered(100);
      const [grant] = await books.grantsOf(workspaceId);
      const [transaction] = await books.transactionsOf(workspaceId);
      const waiting = await requested(grantInput(workspaceId));
      await backdate(waiting.id, 16);
      const crowded = await metered(10, daysFromNow(-4));
      for (const days of [-3, -2, -1]) await setAllowance(crowded, 10, daysFromNow(days));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET remaining = 99 WHERE id = $1`,
        [grant.id],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_transactions SET amount = 101 WHERE id = $1`,
        [transaction.id],
      );

      const report = await crons.reconcile();

      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET remaining = 100 WHERE id = $1`,
        [grant.id],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_transactions SET amount = 100 WHERE id = $1`,
        [transaction.id],
      );
      expect(report?.unbalancedGrants).toContain(grant.id);
      expect(report?.unbalancedTransactions).toContain(transaction.id);
      expect(report?.stalePending).toContain(waiting.id);
      expect(report?.crowdedWorkspaces).toContain(crowded);
      expect(report?.crowdedWorkspaces).not.toContain(workspaceId);
      const logged = error.mock.calls.map(([message]) => String(message)).join('\n');
      for (const id of [grant.id, transaction.id, waiting.id, crowded]) {
        expect(logged).toContain(id);
      }
      expect(logged).not.toContain('e2e grant');
    });
  });
});
