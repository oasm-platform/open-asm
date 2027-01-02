// First: turns control plane mode on before AppModule is imported
import {
  CONTROL_PLANE_SECRET,
  entitlements,
  FakeControlPlane,
  type FakePlan,
} from './helpers/control-plane';

import { AppModule } from '@/app.module';
import { configureApp, createHttpAdapter } from '@/bootstrap/configure-app';
import { CONTROL_PLANE_MODE, ControlPlaneMode } from '@/ee/control-plane/control-plane-mode';
import type { WorkspacePlanSnapshot } from '@/ee/control-plane/control-plane.client';
import { WorkspacePlanService } from '@/ee/control-plane/workspace-plan.service';
import { WorkspacePlanSync } from '@/ee/control-plane/workspace-plan.sync';
import { periodAt, periodStart } from '@/ee/workspace-credits/domain/credit-period';
import { WorkspaceCreditsCrons } from '@/ee/workspace-credits/workspace-credits.crons';
import {
  WORKSPACE_CREDITS_PORT,
  type WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import {
  WORKSPACE_CREATING_EVENT,
  type WorkspaceCreatingEvent,
} from '@/modules/workspaces/workspace.events';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import type { DataSource } from 'typeorm';
import {
  closeTestApp,
  createTestApp,
  stopScheduledWork,
  type TestApp,
} from './helpers/app';
import { wsHeaders } from './helpers/auth';
import {
  brokenInvariants,
  forgetCredits,
  removeControlPlaneMode,
  seedGrant,
} from './helpers/credits';
import { cleanupE2eData, createUser, createWorkspace, type TestUser } from './helpers/workspace';

interface PlanRow {
  workspaceId: string;
  ownerUserId: string;
  planCode: string;
  snapshot: {
    current: { limits: { monthlyCredits: number } };
    nextEffectiveAt: string | null;
  };
  periodAnchor: Date;
  version: string;
  creditsRevokedBefore: Date | null;
  status: 'pending' | 'confirmed';
  syncedAt: Date | null;
}

interface GrantRow {
  id: string;
  category: 'plan' | 'bonus';
  amount: number;
  remaining: number;
  startsAt: Date;
  revokedAt: Date | null;
}

const controlPlane = new FakeControlPlane();

const userIds: string[] = [];
const workspaceIds: string[] = [];

const planRow = async (dataSource: DataSource, workspaceId: string): Promise<PlanRow | undefined> => {
  const [row] = await dataSource.query<PlanRow[]>(
    `SELECT * FROM ee_workspace_plans WHERE "workspaceId" = $1`,
    [workspaceId],
  );
  return row;
};

async function until(condition: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('the condition was never met');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('workspace plans in control plane mode (e2e)', () => {
  let testApp: TestApp;
  let dataSource: DataSource;
  let credits: WorkspaceCreditsPort;
  let plans: WorkspacePlanService;
  let sync: WorkspacePlanSync;
  let errorLog: jest.SpyInstance;

  beforeAll(async () => {
    await controlPlane.start();
    testApp = await createTestApp();
    dataSource = testApp.dataSource;
    credits = testApp.app.get<WorkspaceCreditsPort>(WORKSPACE_CREDITS_PORT, { strict: false });
    plans = testApp.app.get(WorkspacePlanService, { strict: false });
    sync = testApp.app.get(WorkspacePlanSync, { strict: false });
    // Fetches the default plan, which new workspaces are provisioned from
    await sync.syncPlans();
  });

  beforeEach(() => {
    controlPlane.reset();
    errorLog = jest.spyOn(Logger.prototype, 'error');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    expect(await brokenInvariants(dataSource, workspaceIds)).toEqual({ b1: [], b2: [] });
  });

  afterAll(async () => {
    if (testApp) {
      await dataSource.query(
        `DELETE FROM ee_workspace_credit_allocations WHERE "grantId" IN
           (SELECT id FROM ee_workspace_credit_grants WHERE "workspaceId" = ANY($1))`,
        [workspaceIds],
      );
      for (const table of ['ee_workspace_credit_grants', 'ee_workspace_credit_transactions']) {
        await dataSource.query(`DELETE FROM ${table} WHERE "workspaceId" = ANY($1)`, [workspaceIds]);
      }
      await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = ANY($1)`, [
        workspaceIds,
      ]);
      await cleanupE2eData(dataSource, { workspaceIds, userIds });
      await removeControlPlaneMode(dataSource);
      await closeTestApp(testApp.app);
    }
    await controlPlane.stop();
  });

  const row = (workspaceId: string) => planRow(dataSource, workspaceId);

  const newUser = async (): Promise<TestUser> => {
    const user = await createUser(testApp.server, { name: 'E2E plans' });
    userIds.push(user.userId);
    return user;
  };

  const createFor = async (user: TestUser): Promise<string> => {
    const { id } = await createWorkspace(testApp.server, user);
    workspaceIds.push(id);
    return id;
  };

  const confirmed = (workspaceId: string) =>
    until(async () => (await row(workspaceId))?.status === 'confirmed');

  /** A workspace of its own owner, registered with the control plane. */
  const newWorkspace = async (): Promise<string> => {
    const workspaceId = await createFor(await newUser());
    await confirmed(workspaceId);
    return workspaceId;
  };

  /** The database clock, which every anchor and mark is compared with. */
  const dbNow = async (offsetMs = 0): Promise<Date> => {
    const [{ now }] = await dataSource.query<{ now: Date }[]>(
      `SELECT date_trunc('milliseconds', clock_timestamp()) AS now`,
    );
    return new Date(now.getTime() + offsetMs);
  };

  const grants = (workspaceId: string, category?: 'plan' | 'bonus') =>
    dataSource.query<GrantRow[]>(
      `SELECT * FROM ee_workspace_credit_grants
        WHERE "workspaceId" = $1 AND ($2::text IS NULL OR category = $2)
        ORDER BY seq`,
      [workspaceId, category ?? null],
    );

  const revocations = async (workspaceId: string): Promise<number> => {
    const [{ count }] = await dataSource.query<{ count: string }[]>(
      `SELECT COUNT(*) AS count FROM ee_workspace_credit_transactions
        WHERE "workspaceId" = $1 AND type = 'revoke'`,
      [workspaceId],
    );
    return Number(count);
  };

  const account = async (workspaceId: string) => {
    const [found] = await dataSource.query<
      { monthlyAllowance: number; periodAnchor: Date; periodEnd: Date }[]
    >(`SELECT * FROM ee_workspace_credits WHERE "workspaceId" = $1`, [workspaceId]);
    return found;
  };

  const available = async (workspaceId: string): Promise<number> => {
    const balance = await credits.getBalance(workspaceId);
    if (!balance.metered) throw new Error('expected a metered workspace');
    return balance.available;
  };

  /**
   * Time travel: the current period and its grant move one month back, so the
   * next settle finds the period over and opens the current one.
   */
  const endPeriod = async (workspaceId: string): Promise<void> => {
    await dataSource.query(
      `UPDATE ee_workspace_credits
          SET "periodStart" = "periodStart" - interval '31 days', "periodEnd" = "periodStart"
        WHERE "workspaceId" = $1`,
      [workspaceId],
    );
    await dataSource.query(
      `UPDATE ee_workspace_credit_grants
          SET "expiresAt" = "startsAt", "startsAt" = "startsAt" - interval '31 days'
        WHERE "workspaceId" = $1 AND category = 'plan'`,
      [workspaceId],
    );
    await dataSource.query(
      `UPDATE ee_workspace_credit_transactions
          SET "idempotencyKey" = 'past:' || id
        WHERE "workspaceId" = $1 AND "grantCategory" = 'plan'`,
      [workspaceId],
    );
  };

  const debit = (workspaceId: string, amount = 1) =>
    dataSource.transaction((manager) =>
      credits.debit(manager, {
        workspaceId,
        amount,
        idempotencyKey: randomUUID(),
        reason: 'e2e debit',
      }),
    );

  /** A purchase: a new anchor and allowance on the control plane. */
  const purchase = async (workspaceId: string, monthlyCredits: number) =>
    controlPlane.change(workspaceId, {
      planCode: 'pro',
      periodAnchor: (await dbNow()).toISOString(),
      current: entitlements(monthlyCredits, { pdfReport: true }),
    });

  const loggedErrors = () => errorLog.mock.calls.flat().map(String);

  describe('applying a snapshot', () => {
    it('grants a bought plan at once, from its current allowance', async () => {
      const workspaceId = await newWorkspace();

      const bought = await purchase(workspaceId, 50_000);
      await plans.sync(workspaceId);

      expect(await row(workspaceId)).toMatchObject({
        planCode: 'pro',
        version: String(bought.version),
        status: 'confirmed',
        periodAnchor: new Date(bought.periodAnchor),
      });
      expect((await grants(workspaceId, 'plan')).map((grant) => grant.amount)).toEqual([
        1_000, 50_000,
      ]);
      expect(await available(workspaceId)).toBe(51_000);
    });

    it('keeps the running grant on a quota change and applies it at the next reset', async () => {
      const workspaceId = await newWorkspace();
      controlPlane.change(workspaceId, {
        next: entitlements(300),
        nextPlanCode: 'free',
        nextEffectiveAt: (await account(workspaceId)).periodEnd.toISOString(),
      });

      await plans.sync(workspaceId);

      expect(await grants(workspaceId)).toMatchObject([{ amount: 1_000, remaining: 1_000 }]);
      expect((await account(workspaceId)).monthlyAllowance).toBe(300);
      await endPeriod(workspaceId);
      await debit(workspaceId);
      expect((await grants(workspaceId)).at(-1)).toMatchObject({ amount: 300, remaining: 299 });
    });

    it('takes a change that is already due as the current one', async () => {
      const workspaceId = await newWorkspace();
      controlPlane.change(workspaceId, {
        next: entitlements(300),
        nextPlanCode: 'free',
        nextEffectiveAt: (await dbNow(-1_000)).toISOString(),
      });

      await plans.sync(workspaceId);

      expect((await account(workspaceId)).monthlyAllowance).toBe(300);
    });

    it('ignores a version that is not newer than the stored one', async () => {
      const workspaceId = await newWorkspace();
      const bought = await purchase(workspaceId, 500);
      await plans.sync(workspaceId);

      for (const version of [bought.version, bought.version - 1]) {
        controlPlane.plans.set(workspaceId, {
          ...bought,
          version,
          current: entitlements(9_000),
          periodAnchor: (await dbNow()).toISOString(),
        });
        await plans.sync(workspaceId);
      }

      expect((await account(workspaceId)).monthlyAllowance).toBe(500);
      expect(await grants(workspaceId)).toHaveLength(2);
      expect((await row(workspaceId))?.version).toBe(String(bought.version));
    });

    it('grants nothing more for the same snapshot, or for the anchor it sent', async () => {
      const workspaceId = await newWorkspace();
      expect(await grants(workspaceId)).toHaveLength(1);

      await plans.register(workspaceId);
      await plans.sync(workspaceId);
      await purchase(workspaceId, 500);
      await plans.sync(workspaceId);
      await plans.sync(workspaceId);

      expect(await grants(workspaceId)).toHaveLength(2);
    });

    it('compares versions as numbers, not as text', async () => {
      const workspaceId = await newWorkspace();
      const plan = controlPlane.plans.get(workspaceId)!;
      for (const version of [9_000_000, 10_000_000]) {
        controlPlane.plans.set(workspaceId, {
          ...plan,
          version,
          current: entitlements(version / 1_000_000),
        });
        await plans.sync(workspaceId);
      }

      expect((await account(workspaceId)).monthlyAllowance).toBe(10);
    });

    it('keeps the stored anchor when the new one is earlier, and logs it', async () => {
      const workspaceId = await newWorkspace();
      const stored = (await account(workspaceId)).periodAnchor;
      const changed = controlPlane.change(workspaceId, {
        periodAnchor: (await dbNow(-40 * 24 * 60 * 60 * 1000)).toISOString(),
        current: entitlements(77),
      });

      await plans.sync(workspaceId);

      expect(await account(workspaceId)).toMatchObject({
        monthlyAllowance: 77,
        periodAnchor: stored,
      });
      expect(await row(workspaceId)).toMatchObject({
        version: String(changed.version),
        periodAnchor: stored,
        status: 'confirmed',
      });
      expect(await grants(workspaceId)).toHaveLength(1);
      expect(loggedErrors().join()).toContain('period anchor');
    });

    it('takes an anchor over 5 minutes ahead once the clock allows, not before', async () => {
      const workspaceId = await newWorkspace();
      const before = (await row(workspaceId))!;
      const stored = (await account(workspaceId)).periodAnchor;
      // Refused now, within the limit six seconds later
      const anchor = await dbNow(5 * 60 * 1000 + 5_000);
      const changed = controlPlane.change(workspaceId, {
        planCode: 'pro',
        periodAnchor: anchor.toISOString(),
        current: entitlements(77),
      });

      await plans.sync(workspaceId);

      expect(await account(workspaceId)).toMatchObject({
        monthlyAllowance: 77,
        periodAnchor: stored,
      });
      expect(await row(workspaceId)).toMatchObject({
        planCode: 'pro',
        version: before.version,
        periodAnchor: stored,
        status: 'pending',
      });
      expect(await grants(workspaceId)).toHaveLength(1);
      expect(loggedErrors().join()).toContain('period anchor');

      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await sync.syncPlans();

      expect(await row(workspaceId)).toMatchObject({
        version: String(changed.version),
        periodAnchor: anchor,
        status: 'confirmed',
      });
      expect((await account(workspaceId)).periodAnchor).toEqual(anchor);
      expect((await grants(workspaceId)).map((grant) => grant.amount)).toEqual([1_000, 77]);
    });

    /** Answers for a workspace, numbered from its stored version. */
    const answersFor = async (workspaceId: string) => {
      const { version, periodAnchor } = (await row(workspaceId))!;
      const answer = (
        step: number,
        planCode: string,
        monthlyCredits: number,
        patch: Partial<WorkspacePlanSnapshot> = {},
      ): WorkspacePlanSnapshot => ({
        workspaceId,
        planCode,
        periodAnchor,
        version: Number(version) + step,
        current: entitlements(monthlyCredits),
        nextPlanCode: null,
        next: null,
        nextEffectiveAt: null,
        revokePlanCreditsIssuedBefore: null,
        subscription: null,
        ...patch,
      });
      return { version, answer };
    };

    it('does not let a late older answer replace a deferred newer one', async () => {
      const workspaceId = await newWorkspace();
      const { version, answer } = await answersFor(workspaceId);

      // Too far ahead to be taken: stored, but its version is not
      const tooFarAhead = await dbNow(10 * 60 * 1000);
      await plans.apply(answer(2, 'newer', 50_000, { periodAnchor: tooFarAhead }));
      await plans.apply(answer(1, 'older', 7_000));

      expect(await row(workspaceId)).toMatchObject({
        planCode: 'newer',
        status: 'pending',
        version,
      });
      expect((await account(workspaceId)).monthlyAllowance).toBe(50_000);
    });

    it('does not confirm a newer answer deferred while an older one stores its mark', async () => {
      const workspaceId = await newWorkspace();
      const { version, answer } = await answersFor(workspaceId);
      const revokePlanCreditsIssuedBefore = await dbNow();
      const newer = answer(2, 'newer', 50_000, {
        periodAnchor: await dbNow(10 * 60 * 1000),
        revokePlanCreditsIssuedBefore,
      });
      const query = dataSource.query.bind(dataSource);
      const spy = jest.spyOn(dataSource, 'query').mockImplementation(async (sql, parameters) => {
        if (sql.includes('SET "creditsRevokedBefore"')) {
          spy.mockRestore();
          await plans.apply(newer);
        }
        return query(sql, parameters);
      });

      await plans.apply(answer(1, 'older', 7_000, { revokePlanCreditsIssuedBefore }));

      expect(await row(workspaceId)).toMatchObject({
        planCode: 'newer',
        status: 'pending',
        version: String(Number(version) + 1),
        creditsRevokedBefore: null,
      });
    });

    it('accepts an anchor slightly ahead of the clock', async () => {
      const workspaceId = await newWorkspace();
      const anchor = await dbNow(2 * 60 * 1000);
      controlPlane.change(workspaceId, {
        periodAnchor: anchor.toISOString(),
        current: entitlements(77),
      });

      await plans.sync(workspaceId);

      expect((await account(workspaceId)).periodAnchor).toEqual(anchor);
    });

    it('ends on the newest version whatever order concurrent answers arrive in', async () => {
      const workspaceId = await newWorkspace();
      const { periodAnchor } = (await row(workspaceId))!;
      const snapshot = (version: number): WorkspacePlanSnapshot => ({
        workspaceId,
        planCode: `v${version}`,
        periodAnchor,
        version,
        current: entitlements(version),
        nextPlanCode: null,
        next: null,
        nextEffectiveAt: null,
        revokePlanCreditsIssuedBefore: null,
        subscription: null,
      });
      const first = controlPlane.plans.get(workspaceId)!.version;
      const versions = [3, 9, 1, 7, 10, 2, 8, 4, 6, 5].map((n) => first + n);

      await Promise.all(versions.map((version) => plans.apply(snapshot(version))));

      expect(await row(workspaceId)).toMatchObject({
        version: String(first + 10),
        planCode: `v${first + 10}`,
      });
      expect((await account(workspaceId)).monthlyAllowance).toBe(first + 10);
      expect(await grants(workspaceId)).toHaveLength(1);
    });

    it('stores and shows no plan of a workspace it does not know', async () => {
      const workspaceId = randomUUID();
      controlPlane.change(workspaceId, {});

      await plans.sync(workspaceId);

      expect(await row(workspaceId)).toBeUndefined();
    });
  });

  describe('revoking plan credits', () => {
    /** Free grant, a bought one and a bonus; then the control plane revokes. */
    const revokedWorkspace = async () => {
      const workspaceId = await newWorkspace();
      await purchase(workspaceId, 500);
      await plans.sync(workspaceId);
      const bonusId = await seedGrant(dataSource, workspaceId, { amount: 40 });
      const mark = await dbNow();
      controlPlane.change(workspaceId, {
        planCode: 'free',
        periodAnchor: mark.toISOString(),
        current: entitlements(200),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });
      return { workspaceId, bonusId, mark };
    };

    const expectRevokedOnce = async (workspaceId: string, bonusId: string, mark: Date) => {
      const all = await grants(workspaceId);
      const before = all.filter((g) => g.category === 'plan' && g.startsAt < mark);
      expect(before.map((g) => [g.amount, g.remaining, g.revokedAt !== null])).toEqual([
        [1_000, 0, true],
        [500, 0, true],
      ]);
      expect(all.find((g) => g.id === bonusId)).toMatchObject({ remaining: 40, revokedAt: null });
      expect(all.filter((g) => g.category === 'plan' && g.startsAt >= mark)).toMatchObject([
        { amount: 200, remaining: 200, revokedAt: null },
      ]);
      expect(await revocations(workspaceId)).toBe(2);
      expect(await row(workspaceId)).toMatchObject({
        creditsRevokedBefore: mark,
        status: 'confirmed',
      });
      expect(await available(workspaceId)).toBe(240);
    };

    it('takes the unused plan credits issued before the mark, once', async () => {
      const { workspaceId, bonusId, mark } = await revokedWorkspace();

      await plans.sync(workspaceId);
      await expectRevokedOnce(workspaceId, bonusId, mark);
      // Members read it in their history
      expect(
        await dataSource.query(
          `SELECT DISTINCT reason FROM ee_workspace_credit_transactions
            WHERE "workspaceId" = $1 AND type = 'revoke'`,
          [workspaceId],
        ),
      ).toEqual([{ reason: 'Plan changed' }]);

      // The mark stays on every later version
      controlPlane.change(workspaceId, { planCode: 'free' });
      await plans.sync(workspaceId);
      await expectRevokedOnce(workspaceId, bonusId, mark);
    });

    it('still revokes when the version that set the mark was missed', async () => {
      const { workspaceId, bonusId, mark } = await revokedWorkspace();
      controlPlane.change(workspaceId, { planCode: 'free' });

      await plans.sync(workspaceId);

      await expectRevokedOnce(workspaceId, bonusId, mark);
    });

    it('is repaired by the next sync after a crash before the snapshot was saved', async () => {
      const { workspaceId, bonusId, mark } = await revokedWorkspace();
      jest.spyOn(credits, 'setAllowance').mockRejectedValueOnce(new Error('crash'));

      await expect(plans.sync(workspaceId)).rejects.toThrow('crash');
      expect((await row(workspaceId))?.creditsRevokedBefore).toBeNull();
      expect(await revocations(workspaceId)).toBe(2);

      await plans.sync(workspaceId);
      await expectRevokedOnce(workspaceId, bonusId, mark);
    });

    it('is repaired by the cron after a crash before the mark was stored', async () => {
      const { workspaceId, bonusId, mark } = await revokedWorkspace();
      let crash = false;
      const setAllowance = credits.setAllowance.bind(credits);
      const listGrants = credits.listGrants.bind(credits);
      jest.spyOn(credits, 'setAllowance').mockImplementation(async (input) => {
        const balance = await setAllowance(input);
        crash = true;
        return balance;
      });
      jest
        .spyOn(credits, 'listGrants')
        .mockImplementation((...args) =>
          crash ? Promise.reject(new Error('crash')) : listGrants(...args),
        );

      await expect(plans.sync(workspaceId)).rejects.toThrow('crash');
      expect(await row(workspaceId)).toMatchObject({
        creditsRevokedBefore: null,
        status: 'pending',
      });
      jest.restoreAllMocks();

      await sync.syncPlans();
      await expectRevokedOnce(workspaceId, bonusId, mark);
    });

    it('also takes a period the old allowance opened while being revoked', async () => {
      const workspaceId = await newWorkspace();
      // The period is over and nothing has settled it yet
      await endPeriod(workspaceId);
      const mark = await dbNow();
      controlPlane.change(workspaceId, {
        current: entitlements(50),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });

      await plans.sync(workspaceId);

      expect(await available(workspaceId)).toBe(0);
      expect((await account(workspaceId)).monthlyAllowance).toBe(50);
    });

    it('takes the free credits of a workspace that holds no free allowance', async () => {
      const workspaceId = await newWorkspace();
      const mark = await dbNow();
      controlPlane.change(workspaceId, {
        current: entitlements(0),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });

      await plans.sync(workspaceId);

      expect(await available(workspaceId)).toBe(0);
      expect(await revocations(workspaceId)).toBe(1);
    });
  });

  describe('revoking plan credits that a reset brought back', () => {
    const livePlanGrants = async (workspaceId: string): Promise<number[]> => {
      const rows = await dataSource.query<{ amount: number }[]>(
        `SELECT amount FROM ee_workspace_credit_grants
          WHERE "workspaceId" = $1 AND category = 'plan' AND "revokedAt" IS NULL
            AND "expiresAt" > clock_timestamp() ORDER BY seq`,
        [workspaceId],
      );
      return rows.map((grant) => grant.amount);
    };

    /** Grants with more than one `revoke` row. */
    const revokedTwice = async (workspaceId: string): Promise<string[]> => {
      const rows = await dataSource.query<{ grantId: string }[]>(
        `SELECT a."grantId" FROM ee_workspace_credit_allocations a
           JOIN ee_workspace_credit_transactions t ON t.id = a."transactionId"
          WHERE t."workspaceId" = $1 AND t.type = 'revoke'
          GROUP BY a."grantId" HAVING COUNT(*) > 1`,
        [workspaceId],
      );
      return rows.map((found) => found.grantId);
    };

    /**
     * The running period of the latest plan grant now ends in `inMs`, as if its
     * anchor were a year old.
     */
    const resetSoon = async (workspaceId: string, inMs = 300) => {
      const end = await dbNow(inMs);
      const anchor = new Date(end);
      anchor.setUTCFullYear(anchor.getUTCFullYear() - 1);
      const start = periodStart(anchor, 11);
      await dataSource.query(
        `UPDATE ee_workspace_credits
            SET "periodAnchor" = $2, "periodStart" = $3, "periodEnd" = $4
          WHERE "workspaceId" = $1`,
        [workspaceId, anchor, start, end],
      );
      await dataSource.query(
        `UPDATE ee_workspace_plans SET "periodAnchor" = $2 WHERE "workspaceId" = $1`,
        [workspaceId, anchor],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET "startsAt" = $2, "expiresAt" = $3
          WHERE id = (SELECT id FROM ee_workspace_credit_grants
                       WHERE "workspaceId" = $1 AND category = 'plan'
                       ORDER BY seq DESC LIMIT 1)`,
        [workspaceId, start, end],
      );
      const passed = async () => {
        while ((await dbNow()) <= end) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      return { anchor, end, passed };
    };

    const sweep = () => testApp.app.get(WorkspaceCreditsCrons, { strict: false }).sweep();

    /** A bought plan of 500 which ends at the mark; its old period then resets. */
    const endedBeforeReset = async () => {
      const workspaceId = await newWorkspace();
      await purchase(workspaceId, 500);
      await plans.sync(workspaceId);
      const reset = await resetSoon(workspaceId);
      const mark = await dbNow();
      controlPlane.change(workspaceId, {
        planCode: 'free',
        periodAnchor: mark.toISOString(),
        current: entitlements(200),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });
      await reset.passed();
      return { workspaceId, mark };
    };

    const expectOnlyNewPlan = async (workspaceId: string, mark: Date, amounts = [200]) => {
      expect(await livePlanGrants(workspaceId)).toEqual(amounts);
      expect(await revokedTwice(workspaceId)).toEqual([]);
      expect(await row(workspaceId)).toMatchObject({
        creditsRevokedBefore: mark,
        status: 'confirmed',
      });
    };

    it.each([
      ['a debit opened it', async (workspaceId: string) => void (await debit(workspaceId))],
      ['the sweep opened it', async () => sweep()],
      ['revoking opens it', () => Promise.resolve()],
    ])('takes a period of the old anchor after the mark when %s', async (_case, settle) => {
      const { workspaceId, mark } = await endedBeforeReset();
      await settle(workspaceId);

      await plans.sync(workspaceId);

      await expectOnlyNewPlan(workspaceId, mark);
      expect(await available(workspaceId)).toBe(200);
    });

    it('takes it after an outage that spanned several resets', async () => {
      const workspaceId = await newWorkspace();
      await purchase(workspaceId, 500);
      await plans.sync(workspaceId);
      const anchor = await dbNow(-400 * 24 * 60 * 60 * 1000);
      const start = periodStart(anchor, 8);
      const end = periodStart(anchor, 9);
      await dataSource.query(
        `UPDATE ee_workspace_credits
            SET "periodAnchor" = $2, "periodStart" = $3, "periodEnd" = $4
          WHERE "workspaceId" = $1`,
        [workspaceId, anchor, start, end],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET "startsAt" = $2, "expiresAt" = $3
          WHERE "workspaceId" = $1`,
        [workspaceId, start, end],
      );
      await dataSource.query(
        `UPDATE ee_workspace_plans SET "periodAnchor" = $2 WHERE "workspaceId" = $1`,
        [workspaceId, anchor],
      );
      const mark = await dbNow(-60 * 24 * 60 * 60 * 1000);
      controlPlane.change(workspaceId, {
        planCode: 'free',
        periodAnchor: mark.toISOString(),
        current: entitlements(200),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });

      await plans.sync(workspaceId);

      await expectOnlyNewPlan(workspaceId, mark);
    });

    it('takes it when the plan ended and was bought again before the sync', async () => {
      const { workspaceId, mark } = await endedBeforeReset();
      await debit(workspaceId);
      await purchase(workspaceId, 900);

      await plans.sync(workspaceId);

      await expectOnlyNewPlan(workspaceId, mark, [900]);
      expect(await available(workspaceId)).toBe(900);
    });

    it('takes every plan grant of a blocked workspace, on the grid too', async () => {
      const workspaceId = await newWorkspace();
      const { anchor, passed } = await resetSoon(workspaceId);
      const mark = await dbNow();
      controlPlane.change(workspaceId, {
        periodAnchor: anchor.toISOString(),
        current: entitlements(0),
        next: entitlements(1_000),
        nextPlanCode: 'free',
        nextEffectiveAt: periodStart(anchor, 13).toISOString(),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });
      await passed();
      await debit(workspaceId);

      await plans.sync(workspaceId);

      await expectOnlyNewPlan(workspaceId, mark, []);
      expect(await available(workspaceId)).toBe(0);
      expect((await account(workspaceId)).monthlyAllowance).toBe(1_000);
    });

    it('takes the free grant when the mark is before the local anchor', async () => {
      const workspaceId = await newWorkspace();
      const local = (await row(workspaceId))!.periodAnchor;
      const mark = new Date(local.getTime() - 1_000);
      controlPlane.change(workspaceId, {
        current: entitlements(0),
        revokePlanCreditsIssuedBefore: mark.toISOString(),
      });

      await plans.sync(workspaceId);

      await expectOnlyNewPlan(workspaceId, mark, []);
      expect(await available(workspaceId)).toBe(0);
    });

    it.each([
      [
        'during the first revocation',
        () => {
          jest.spyOn(credits, 'revokeGrant').mockRejectedValueOnce(new Error('crash'));
        },
      ],
      [
        'before the snapshot is saved',
        () => {
          jest.spyOn(credits, 'setAllowance').mockRejectedValueOnce(new Error('crash'));
        },
      ],
      [
        'during the second revocation',
        () => {
          const setAllowance = credits.setAllowance.bind(credits);
          jest.spyOn(credits, 'setAllowance').mockImplementation(async (input) => {
            const balance = await setAllowance(input);
            jest.spyOn(credits, 'listGrants').mockRejectedValue(new Error('crash'));
            return balance;
          });
        },
      ],
      [
        'before the mark is stored',
        () => {
          const query = dataSource.query.bind(dataSource);
          jest.spyOn(dataSource, 'query').mockImplementation((sql: string, parameters) =>
            sql.includes('SET "creditsRevokedBefore"')
              ? Promise.reject(new Error('crash'))
              : query(sql, parameters),
          );
        },
      ],
    ])('is repaired after a crash %s', async (_case, crash) => {
      const { workspaceId, mark } = await endedBeforeReset();
      crash();

      await expect(plans.sync(workspaceId)).rejects.toThrow('crash');
      jest.restoreAllMocks();
      expect((await row(workspaceId))?.creditsRevokedBefore).toBeNull();
      await plans.sync(workspaceId);
      await plans.sync(workspaceId);

      await expectOnlyNewPlan(workspaceId, mark);
      expect(await available(workspaceId)).toBe(200);
    });
  });

  describe('deleted workspaces and the free allowance', () => {
    const remove = (workspaceId: string) =>
      dataSource.query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);

    const methods = (workspaceId: string) =>
      controlPlane.requestsFor(workspaceId).map((r) => r.method);

    /** The position of the first such request in the log. */
    const firstAt = (method: string, workspaceId: string) =>
      controlPlane.requests.indexOf(controlPlane.requestsFor(workspaceId, method)[0]);

    /** Created while the control plane is down, so never registered. */
    const unregistered = async (user: TestUser): Promise<string> => {
      controlPlane.down = true;
      const workspaceId = await createFor(user);
      await until(() => controlPlane.requestsFor(workspaceId, 'PUT').length > 0);
      return workspaceId;
    };

    // Reports whatever earlier tests left behind
    beforeAll(async () => {
      await sync.syncPlans();
    });

    it('keeps a tombstone for a month, with no free credits for a new workspace', async () => {
      const user = await newUser();
      const first = await createFor(user);
      await confirmed(first);
      await remove(first);
      await sync.syncPlans();
      expect(await row(first)).toMatchObject({ status: 'deleted' });
      controlPlane.down = true;

      const second = await createFor(user);

      expect(await available(second)).toBe(0);
      const reportedDaysAgo = (days: number) =>
        dataSource.query(
          `UPDATE ee_workspace_plans SET "syncedAt" = now() - make_interval(days => $2)
            WHERE "workspaceId" = $1`,
          [first, days],
        );
      await reportedDaysAgo(27);
      await sync.syncPlans();
      expect(await row(first)).toMatchObject({ status: 'deleted' });
      await reportedDaysAgo(32);
      await sync.syncPlans();
      expect(await row(first)).toBeUndefined();
    });

    it('tells the control plane about a workspace deleted before it was registered', async () => {
      const workspaceId = await unregistered(await newUser());
      await remove(workspaceId);
      controlPlane.down = false;
      controlPlane.requests.length = 0;

      await sync.syncPlans();

      expect(methods(workspaceId)).toEqual(['PUT', 'DELETE']);
      expect(await row(workspaceId)).toMatchObject({ status: 'deleted' });
    });

    it('takes back a registration that arrives after the workspace is gone', async () => {
      const workspaceId = await unregistered(await newUser());
      controlPlane.down = false;
      controlPlane.requests.length = 0;
      let release = (): void => undefined;
      controlPlane.gate = new Promise<void>((resolve) => (release = resolve));

      const registering = plans.register(workspaceId);
      await until(() => controlPlane.requestsFor(workspaceId, 'PUT').length > 0);
      await remove(workspaceId);
      release();
      await registering;

      expect(methods(workspaceId)).toEqual(['PUT', 'DELETE']);
      expect(controlPlane.owners.has(workspaceId)).toBe(false);
    });

    it('reports the deletions of the owner before registering the next workspace', async () => {
      const user = await newUser();
      const first = await createFor(user);
      await confirmed(first);
      await remove(first);
      controlPlane.requests.length = 0;

      const second = await createFor(user);
      await confirmed(second);

      expect(firstAt('DELETE', first)).toBeGreaterThanOrEqual(0);
      expect(firstAt('DELETE', first)).toBeLessThan(firstAt('PUT', second));
      expect(await row(first)).toMatchObject({ status: 'deleted' });
      // It holds the allowance now, but this period was granted already
      expect(await available(second)).toBe(0);
      expect((await account(second)).monthlyAllowance).toBe(1_000);
      await endPeriod(second);
      await debit(second);
      expect(await grants(second)).toMatchObject([{ amount: 1_000, remaining: 999 }]);
    });

    it('gives a confirmed allowance at once to a workspace provisioned with none', async () => {
      const user = await newUser();
      const first = await createFor(user);
      await confirmed(first);
      // The control plane counts the first one no longer: the next holds the allowance
      controlPlane.owners.delete(first);

      const second = await createFor(user);
      await confirmed(second);

      expect(await available(second)).toBe(1_000);
    });

    it('registers the older pending workspace of an owner first', async () => {
      const user = await newUser();
      const first = await unregistered(user);
      controlPlane.down = false;
      controlPlane.failing.add(first);
      controlPlane.requests.length = 0;

      const second = await createFor(user);
      await until(() => controlPlane.requestsFor(first, 'PUT').length > 0);
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(controlPlane.requestsFor(second)).toEqual([]);
      expect(await row(second)).toMatchObject({ status: 'pending', version: '0' });

      controlPlane.failing.clear();
      controlPlane.requests.length = 0;
      await sync.syncPlans();

      expect(firstAt('PUT', first)).toBeLessThan(firstAt('PUT', second));
      expect(await available(first)).toBe(1_000);
      expect(await available(second)).toBe(0);
    });

    it('keeps that order when one owner registers concurrently', async () => {
      const user = await newUser();
      const first = await unregistered(user);
      const second = await createFor(user);
      // Its registration starts with the older one, which still fails
      await until(() => controlPlane.requestsFor(first, 'PUT').length > 1);
      controlPlane.down = false;
      controlPlane.requests.length = 0;

      await Promise.all([plans.register(second), plans.register(first), plans.register(second)]);

      expect(firstAt('PUT', first)).toBeLessThan(firstAt('PUT', second));
      expect(await available(first)).toBe(1_000);
      expect(await available(second)).toBe(0);
    });

    it('reports again a workspace registered after its deletion was reported', async () => {
      const workspaceId = await newWorkspace();
      let release = (): void => undefined;
      controlPlane.gate = new Promise<void>((resolve) => (release = resolve));
      controlPlane.requests.length = 0;
      const registering = plans.register(workspaceId);
      await until(() => controlPlane.requestsFor(workspaceId, 'PUT').length > 0);
      // What a concurrent report of the deletion does meanwhile
      await remove(workspaceId);
      await dataSource.query(
        `UPDATE ee_workspace_plans SET status = 'deleted', "syncedAt" = now()
          WHERE "workspaceId" = $1`,
        [workspaceId],
      );
      release();
      await registering;

      expect(await row(workspaceId)).toMatchObject({ status: 'pending' });
      await sync.syncPlans();
      expect(controlPlane.requestsFor(workspaceId, 'DELETE')).toHaveLength(1);
      expect(await row(workspaceId)).toMatchObject({ status: 'deleted' });
    });

    /** What another report of the deletion does while a `PUT` is in flight. */
    const reportedMeanwhile = async (workspaceId: string) => {
      controlPlane.remove(workspaceId);
      await dataSource.query(
        `UPDATE ee_workspace_plans SET status = 'deleted', "syncedAt" = now()
          WHERE "workspaceId" = $1`,
        [workspaceId],
      );
    };

    /** The `PUT` of `send` reaches the control plane after the deletion, and its answer is lost. */
    const loseThePut = async (workspaceId: string, send: () => Promise<void>) => {
      let release = (): void => undefined;
      controlPlane.gate = new Promise<void>((resolve) => (release = resolve));
      controlPlane.requests.length = 0;
      const sending = send().then(
        () => null,
        (error: unknown) => error,
      );
      await until(() => controlPlane.requestsFor(workspaceId, 'PUT').length > 0);
      await remove(workspaceId);
      await reportedMeanwhile(workspaceId);
      controlPlane.losingAnswers.add(workspaceId);
      release();
      expect(await sending).toBeInstanceOf(Error);
    };

    const reportedAgain = async (workspaceId: string) => {
      expect(await row(workspaceId)).toMatchObject({ status: 'pending' });
      controlPlane.losingAnswers.clear();
      await sync.syncPlans();
      expect(controlPlane.plans.has(workspaceId)).toBe(false);
      expect(await row(workspaceId)).toMatchObject({ status: 'deleted' });
    };

    it('reports again when the answer to a late registration is lost', async () => {
      const workspaceId = await newWorkspace();

      await loseThePut(workspaceId, () => plans.register(workspaceId));

      await reportedAgain(workspaceId);
    });

    it('reports again when the answer is lost while reporting an unregistered one', async () => {
      const user = await newUser();
      const workspaceId = await unregistered(user);
      controlPlane.down = false;

      // The row is read while the workspace still looks deleted to this report
      await loseThePut(workspaceId, async () => {
        const stored = (await row(workspaceId))!;
        await plans.reportDeletion({
          workspaceId,
          ownerUserId: stored.ownerUserId,
          periodAnchor: stored.periodAnchor,
          version: stored.version,
        });
      });

      await reportedAgain(workspaceId);
    });

    it('leaves a tombstone alone when its plan is listed as changed', async () => {
      const workspaceId = await newWorkspace();
      await remove(workspaceId);
      await sync.syncPlans();
      controlPlane.change(workspaceId, {});
      controlPlane.requests.length = 0;

      await sync.syncPlans();
      await plans.markPending(workspaceId);

      expect(controlPlane.requestsFor(workspaceId)).toEqual([]);
      expect(await row(workspaceId)).toMatchObject({ status: 'deleted' });
    });
  });

  describe('a change announced for a later reset', () => {
    const monthBack = (date: Date) => {
      const moved = new Date(date);
      moved.setUTCMonth(moved.getUTCMonth() - 1);
      return moved;
    };

    /**
     * A month passes: everything stored moves one back. The anchors are on the
     * 10th, so the grid of resets stays the same.
     */
    const passMonth = async (workspaceId: string): Promise<void> => {
      const back = (column: string) =>
        `"${column}" = ("${column}" AT TIME ZONE 'UTC' - interval '1 month') AT TIME ZONE 'UTC'`;
      await dataSource.query(
        `UPDATE ee_workspace_credits
            SET ${back('periodAnchor')}, ${back('periodStart')}, ${back('periodEnd')}
          WHERE "workspaceId" = $1`,
        [workspaceId],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET ${back('startsAt')}, ${back('expiresAt')}
          WHERE "workspaceId" = $1 AND category = 'plan'`,
        [workspaceId],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_transactions SET "idempotencyKey" = 'past:' || id
          WHERE "workspaceId" = $1 AND "grantCategory" = 'plan'`,
        [workspaceId],
      );
      const stored = (await row(workspaceId))!;
      const { nextEffectiveAt } = stored.snapshot;
      await dataSource.query(
        `UPDATE ee_workspace_plans SET ${back('periodAnchor')}, "snapshot" = $2
          WHERE "workspaceId" = $1`,
        [
          workspaceId,
          JSON.stringify({
            ...stored.snapshot,
            nextEffectiveAt:
              nextEffectiveAt && monthBack(new Date(nextEffectiveAt)).toISOString(),
          }),
        ],
      );
    };

    /** Allows 1000 now, and 300 from the reset after the next one. */
    const announced = async (): Promise<string> => {
      const workspaceId = await newWorkspace();
      const anchor = await dbNow(-45 * 24 * 60 * 60 * 1000);
      anchor.setUTCDate(10);
      const { index, start, end } = periodAt(anchor, await dbNow());
      await dataSource.query(
        `UPDATE ee_workspace_credits
            SET "periodAnchor" = $2, "periodStart" = $3, "periodEnd" = $4
          WHERE "workspaceId" = $1`,
        [workspaceId, anchor, start, end],
      );
      await dataSource.query(
        `UPDATE ee_workspace_credit_grants SET "startsAt" = $2, "expiresAt" = $3
          WHERE "workspaceId" = $1`,
        [workspaceId, start, end],
      );
      await dataSource.query(
        `UPDATE ee_workspace_plans SET "periodAnchor" = $2 WHERE "workspaceId" = $1`,
        [workspaceId, anchor],
      );
      controlPlane.change(workspaceId, {
        periodAnchor: anchor.toISOString(),
        next: entitlements(300),
        nextPlanCode: 'free',
        nextEffectiveAt: periodStart(anchor, index + 2).toISOString(),
      });
      await plans.sync(workspaceId);
      return workspaceId;
    };

    const bothCrons = async () => {
      for (let run = 0; run < 2; run++) {
        await sync.syncPlans();
        await sync.refreshBeforeReset();
      }
    };

    const granted = async (workspaceId: string) =>
      (await grants(workspaceId, 'plan')).map((grant) => grant.amount);

    const allowance = async (workspaceId: string) =>
      (await account(workspaceId)).monthlyAllowance;

    it('grants the current allowance at the next reset and the new one after it', async () => {
      const workspaceId = await announced();
      expect(await allowance(workspaceId)).toBe(1_000);
      controlPlane.down = true;

      await passMonth(workspaceId);
      await bothCrons();
      await debit(workspaceId);

      expect(await granted(workspaceId)).toEqual([1_000, 1_000]);
      // Already set for the reset which ends the running period
      expect(await allowance(workspaceId)).toBe(300);

      await passMonth(workspaceId);
      await debit(workspaceId);
      await bothCrons();

      expect(await granted(workspaceId)).toEqual([1_000, 1_000, 300]);
      expect(await allowance(workspaceId)).toBe(300);
    });

    it('opens the period of the switch with the new allowance when the cron is late', async () => {
      const workspaceId = await announced();
      controlPlane.down = true;
      await passMonth(workspaceId);
      await passMonth(workspaceId);

      await bothCrons();

      expect(await granted(workspaceId)).toEqual([1_000, 300]);
      expect(await allowance(workspaceId)).toBe(300);
    });

    it('drops the change when a newer version cancels it', async () => {
      const workspaceId = await announced();
      await passMonth(workspaceId);
      await bothCrons();
      expect(await allowance(workspaceId)).toBe(300);

      controlPlane.change(workspaceId, {
        periodAnchor: (await row(workspaceId))!.periodAnchor.toISOString(),
        next: null,
        nextPlanCode: null,
        nextEffectiveAt: null,
      });
      await plans.sync(workspaceId);
      expect(await allowance(workspaceId)).toBe(1_000);
      await passMonth(workspaceId);
      await bothCrons();
      await debit(workspaceId);

      expect(await granted(workspaceId)).toEqual([1_000, 1_000, 1_000]);
    });
  });

  describe('a version read after a reset, before the period was opened', () => {
    const granted = async (workspaceId: string) =>
      (await grants(workspaceId, 'plan')).map((grant) => grant.amount);

    const allowance = async (workspaceId: string) =>
      (await account(workspaceId)).monthlyAllowance;

    /** Applies the version that says `patch`, once the period is over. */
    const readAfterReset = async (workspaceId: string, patch: Partial<FakePlan>) => {
      await endPeriod(workspaceId);
      controlPlane.change(workspaceId, patch);
      await plans.sync(workspaceId);
    };

    it('opens it with what applies now when the announced change was cancelled', async () => {
      const workspaceId = await newWorkspace();
      controlPlane.change(workspaceId, {
        next: entitlements(300),
        nextPlanCode: 'free',
        nextEffectiveAt: (await account(workspaceId)).periodEnd.toISOString(),
      });
      await plans.sync(workspaceId);
      expect(await allowance(workspaceId)).toBe(300);

      await readAfterReset(workspaceId, { next: null, nextPlanCode: null, nextEffectiveAt: null });

      expect(await granted(workspaceId)).toEqual([1_000, 1_000]);
      expect(await allowance(workspaceId)).toBe(1_000);
    });

    it('opens it with a lower allowance that applies now', async () => {
      const workspaceId = await newWorkspace();

      await readAfterReset(workspaceId, { current: entitlements(300) });

      expect(await granted(workspaceId)).toEqual([1_000, 300]);
      expect(await allowance(workspaceId)).toBe(300);
    });

    it('opens it with a change that is due by now', async () => {
      const workspaceId = await newWorkspace();

      await readAfterReset(workspaceId, {
        next: entitlements(300),
        nextPlanCode: 'free',
        nextEffectiveAt: (await dbNow(-1_000)).toISOString(),
      });

      expect(await granted(workspaceId)).toEqual([1_000, 300]);
      expect(await allowance(workspaceId)).toBe(300);
    });

    it('does not open it with a change still to come', async () => {
      const workspaceId = await newWorkspace();
      const { periodEnd } = await account(workspaceId);

      await readAfterReset(workspaceId, {
        current: entitlements(500),
        next: entitlements(200),
        nextPlanCode: 'free',
        nextEffectiveAt: periodEnd.toISOString(),
      });

      expect(await granted(workspaceId)).toEqual([1_000, 500]);
      // For the reset which ends the running period
      expect(await allowance(workspaceId)).toBe(200);
    });
  });

  describe('creating a workspace', () => {
    it('grants the default plan at once and registers after commit', async () => {
      const user = await newUser();

      const workspaceId = await createFor(user);

      expect(await grants(workspaceId)).toMatchObject([{ category: 'plan', amount: 1_000 }]);
      await confirmed(workspaceId);
      const stored = (await row(workspaceId))!;
      expect(controlPlane.requestsFor(workspaceId, 'PUT').map((r) => r.body)).toEqual([
        { ownerUserId: user.userId, periodAnchor: stored.periodAnchor.toISOString() },
      ]);
      expect(await grants(workspaceId)).toHaveLength(1);
      expect(stored).toMatchObject({ ownerUserId: user.userId, planCode: 'free' });
    });

    it('gives a second workspace of an owner no free credits', async () => {
      const user = await newUser();
      const first = await createFor(user);
      const second = await createFor(user);

      expect(await grants(second)).toEqual([]);
      expect(await available(first)).toBe(1_000);
      expect(await available(second)).toBe(0);
      await confirmed(second);
      expect(await available(second)).toBe(0);
    });

    it('gives no new free credits for a workspace deleted and created again', async () => {
      const user = await newUser();
      const first = await createFor(user);
      await confirmed(first);
      controlPlane.down = true;
      await dataSource.query('DELETE FROM workspaces WHERE id = $1', [first]);

      const second = await createFor(user);

      expect(await grants(second)).toEqual([]);
      expect(await available(second)).toBe(0);
    });

    it('succeeds with a pending row while the control plane is down', async () => {
      controlPlane.down = true;
      const user = await newUser();

      const workspaceId = await createFor(user);

      await until(() => controlPlane.requestsFor(workspaceId).length > 0);
      expect(await row(workspaceId)).toMatchObject({
        status: 'pending',
        version: '0',
        syncedAt: null,
      });
      expect(await available(workspaceId)).toBe(1_000);
    });

    it('does not wait for the control plane', async () => {
      let release = (): void => undefined;
      controlPlane.gate = new Promise<void>((resolve) => (release = resolve));
      const user = await newUser();
      const started = Date.now();

      const workspaceId = await createFor(user);

      expect(Date.now() - started).toBeLessThan(4_000);
      expect((await row(workspaceId))?.status).toBe('pending');
      release();
      await confirmed(workspaceId);
    });

    it('starts at 0 while the default plan is unknown, then gets the plan', async () => {
      await dataSource.query(
        `UPDATE system_configs SET settings = settings #- '{controlPlane,defaultPlan}'`,
      );
      controlPlane.down = true;
      const user = await newUser();

      const workspaceId = await createFor(user);

      await until(() => controlPlane.requestsFor(workspaceId).length > 0);
      expect(await row(workspaceId)).toMatchObject({ status: 'pending', planCode: '' });
      expect(await available(workspaceId)).toBe(0);
      expect(await plans.view(workspaceId)).toMatchObject({
        planCode: null,
        status: 'pending',
        limits: { monthlyCredits: 0 },
      });

      controlPlane.down = false;
      await sync.syncPlans();

      expect(await row(workspaceId)).toMatchObject({ status: 'confirmed', planCode: 'free' });
      expect(await available(workspaceId)).toBe(1_000);
      await plans.sync(workspaceId);
      expect(await grants(workspaceId)).toHaveLength(1);
    });

    it('leaves nothing behind when the creation rolls back', async () => {
      const emitter = testApp.app.get(EventEmitter2, { strict: false });
      let workspaceId = '';
      const fail = ({ workspaceId: id }: WorkspaceCreatingEvent) => {
        workspaceId = id;
        throw new Error('rolled back');
      };
      emitter.on(WORKSPACE_CREATING_EVENT, fail);
      const user = await newUser();

      try {
        await request(testApp.server)
          .post('/api/workspaces')
          .set('Cookie', user.cookie)
          .send({ name: 'rolled back', description: 'e2e' })
          .expect(500);
      } finally {
        emitter.off(WORKSPACE_CREATING_EVENT, fail);
      }

      expect(workspaceId).not.toBe('');
      expect(await row(workspaceId)).toBeUndefined();
      expect(await account(workspaceId)).toBeUndefined();
      expect(await grants(workspaceId)).toEqual([]);
      expect(controlPlane.requestsFor(workspaceId)).toEqual([]);
    });
  });

  describe('the 5 minute cron', () => {
    const cursor = async (): Promise<unknown> => {
      const [found] = await dataSource.query<{ cursor: unknown }[]>(
        `SELECT settings -> 'controlPlane' ->> 'cursor' AS cursor FROM system_configs`,
      );
      return found.cursor;
    };

    it('applies the changes since its cursor and stores the new one', async () => {
      const workspaceId = await newWorkspace();
      const bought = await purchase(workspaceId, 500);

      await sync.syncPlans();

      expect((await account(workspaceId)).monthlyAllowance).toBe(500);
      expect(Number(await cursor())).toBeGreaterThanOrEqual(bought.version);
      controlPlane.requests.length = 0;
      await sync.syncPlans();
      expect(controlPlane.requestsFor(workspaceId)).toEqual([]);
    });

    it('does not let a failing workspace block the others or the cursor', async () => {
      const failing = await newWorkspace();
      const healthy = await newWorkspace();
      await purchase(failing, 500);
      const bought = await purchase(healthy, 600);
      controlPlane.failing.add(failing);

      await sync.syncPlans();

      expect((await account(healthy)).monthlyAllowance).toBe(600);
      expect((await row(failing))?.status).toBe('pending');
      expect(Number(await cursor())).toBeGreaterThanOrEqual(bought.version);

      controlPlane.failing.clear();
      await sync.syncPlans();
      expect((await account(failing)).monthlyAllowance).toBe(500);
      expect((await row(failing))?.status).toBe('confirmed');
    });

    it('keeps the cursor while the changes cannot be read', async () => {
      const workspaceId = await newWorkspace();
      await sync.syncPlans();
      const before = await cursor();
      await purchase(workspaceId, 500);
      controlPlane.down = true;

      await sync.syncPlans();

      expect(await cursor()).toBe(before);
      expect((await account(workspaceId)).monthlyAllowance).toBe(1_000);
    });

    it('refreshes the default plan', async () => {
      controlPlane.defaultEntitlements = entitlements(1_234);
      await sync.syncPlans();

      const workspaceId = await createFor(await newUser());
      expect((await grants(workspaceId))[0].amount).toBe(1_234);

      controlPlane.defaultEntitlements = entitlements(1_000);
      await sync.syncPlans();
    });

    it('does not enrol a workspace without an owner', async () => {
      const workspaceId = await newWorkspace();
      await forgetCredits(dataSource, workspaceId);
      await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = $1`, [
        workspaceId,
      ]);
      await dataSource.query(`UPDATE workspaces SET "ownerId" = NULL WHERE id = $1`, [workspaceId]);
      controlPlane.requests.length = 0;

      await sync.syncPlans();

      expect(await row(workspaceId)).toBeUndefined();
      expect(controlPlane.requestsFor(workspaceId)).toEqual([]);
      expect(loggedErrors().filter((line) => line.includes(workspaceId))).toEqual([]);
    });

    it('registers a workspace from before the mode, with a stable anchor', async () => {
      const user = await newUser();
      const workspaceId = await createFor(user);
      await confirmed(workspaceId);
      // As if it had been created before control plane mode
      await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = $1`, [
        workspaceId,
      ]);
      for (const table of ['ee_workspace_credit_grants', 'ee_workspace_credit_transactions']) {
        await dataSource.query(
          `DELETE FROM ee_workspace_credit_allocations WHERE "grantId" IN
             (SELECT id FROM ee_workspace_credit_grants WHERE "workspaceId" = $1)`,
          [workspaceId],
        );
        await dataSource.query(`DELETE FROM ${table} WHERE "workspaceId" = $1`, [workspaceId]);
      }
      await dataSource.query(`DELETE FROM ee_workspace_credits WHERE "workspaceId" = $1`, [
        workspaceId,
      ]);
      controlPlane.plans.delete(workspaceId);
      controlPlane.owners.delete(workspaceId);
      controlPlane.requests.length = 0;
      controlPlane.failing.add(workspaceId);

      await sync.syncPlans();

      const enrolled = (await row(workspaceId))!;
      expect(enrolled).toMatchObject({ status: 'pending', ownerUserId: user.userId });
      expect(await available(workspaceId)).toBe(1_000);
      controlPlane.failing.clear();
      await sync.syncPlans();
      const sent = controlPlane
        .requestsFor(workspaceId, 'PUT')
        .map((r) => r.body.periodAnchor);
      expect(sent).toEqual([
        enrolled.periodAnchor.toISOString(),
        enrolled.periodAnchor.toISOString(),
      ]);
      expect((await row(workspaceId))?.status).toBe('confirmed');
      expect(await grants(workspaceId)).toHaveLength(1);
    });

    it('registers at most 200 workspaces per round', async () => {
      // Whatever is left over from other runs first
      await sync.syncPlans();
      const user = await newUser();
      const bulk = await dataSource.query<{ id: string }[]>(
        `INSERT INTO workspaces (id, name, "ownerId")
         SELECT uuid_generate_v4(), 'bulk', $1 FROM generate_series(1, 201)
         RETURNING id`,
        [user.userId],
      );
      const ids = bulk.map((w) => w.id);
      workspaceIds.push(...ids);
      const enrolled = async () => {
        const [{ count }] = await dataSource.query<{ count: string }[]>(
          `SELECT COUNT(*) AS count FROM ee_workspace_plans WHERE "workspaceId" = ANY($1)`,
          [ids],
        );
        return Number(count);
      };

      await sync.syncPlans();
      expect(await enrolled()).toBe(200);
      await sync.syncPlans();
      expect(await enrolled()).toBe(201);
    }, 120_000);

    it('reports a new owner', async () => {
      const workspaceId = await newWorkspace();
      const heir = await newUser();
      await dataSource.query(`UPDATE workspaces SET "ownerId" = $2 WHERE id = $1`, [
        workspaceId,
        heir.userId,
      ]);

      await sync.syncPlans();

      expect(controlPlane.owners.get(workspaceId)).toBe(heir.userId);
      expect((await row(workspaceId))?.ownerUserId).toBe(heir.userId);
    });

    it('reports a deleted workspace, retrying until it is taken', async () => {
      const user = await newUser();
      const workspaceId = await createFor(user);
      await confirmed(workspaceId);
      await request(testApp.server)
        .delete(`/api/workspaces/${workspaceId}`)
        .set(wsHeaders(user.cookie, workspaceId))
        .expect(200);
      controlPlane.failing.add(workspaceId);

      await sync.syncPlans();
      expect(await row(workspaceId)).toBeDefined();

      controlPlane.failing.clear();
      await sync.syncPlans();
      await sync.syncPlans();
      expect(controlPlane.requestsFor(workspaceId, 'DELETE')).toHaveLength(2);
      expect(await row(workspaceId)).toMatchObject({ status: 'deleted' });
    });

    it('does not delete an archived or soft-deleted workspace', async () => {
      const archived = await newWorkspace();
      const softDeleted = await newWorkspace();
      await dataSource.query(`UPDATE workspaces SET "archivedAt" = now() WHERE id = $1`, [
        archived,
      ]);
      await dataSource.query(`UPDATE workspaces SET "deletedAt" = now() WHERE id = $1`, [
        softDeleted,
      ]);

      await sync.syncPlans();

      for (const workspaceId of [archived, softDeleted]) {
        expect(controlPlane.requestsFor(workspaceId, 'DELETE')).toEqual([]);
        expect(await row(workspaceId)).toBeDefined();
      }
    });

    it('keeps the old snapshot and the periods going while the control plane is down', async () => {
      const workspaceId = await newWorkspace();
      await purchase(workspaceId, 500);
      await sync.syncPlans();
      const stored = await row(workspaceId);
      controlPlane.down = true;
      await endPeriod(workspaceId);

      await sync.syncPlans();
      await sync.refreshBeforeReset();
      controlPlane.requests.length = 0;
      await debit(workspaceId);

      expect(controlPlane.requests).toEqual([]);
      expect(await row(workspaceId)).toEqual(stored);
      expect((await grants(workspaceId)).at(-1)).toMatchObject({ amount: 500, remaining: 499 });
    });

    it('logs a refused answer without the secret or the owner', async () => {
      const user = await newUser();
      const workspaceId = await createFor(user);
      await confirmed(workspaceId);
      controlPlane.change(workspaceId, { planCode: '' });

      await sync.syncPlans();

      const logged = loggedErrors().join('\n');
      expect(logged).toContain('invalid planCode');
      expect(logged).not.toContain(CONTROL_PLANE_SECRET);
      expect(logged).not.toContain(user.userId);
      controlPlane.change(workspaceId, { planCode: 'free' });
      await sync.syncPlans();
    });
  });

  describe('the hourly cron', () => {
    /** Moves the stored anchor so that the next reset is `inMs` from now. */
    const resetsIn = async (workspaceId: string, inMs: number) => {
      const anchor = await dbNow(inMs);
      anchor.setUTCFullYear(anchor.getUTCFullYear() - 1);
      await dataSource.query(
        `UPDATE ee_workspace_plans SET "periodAnchor" = $2 WHERE "workspaceId" = $1`,
        [workspaceId, anchor],
      );
    };

    it('fetches the plans that reset within 2 hours', async () => {
      const soon = await newWorkspace();
      const later = await newWorkspace();
      await resetsIn(soon, 60 * 60 * 1000);
      await resetsIn(later, 3 * 60 * 60 * 1000);
      controlPlane.requests.length = 0;

      await sync.refreshBeforeReset();

      expect(controlPlane.requestsFor(soon, 'GET')).toHaveLength(1);
      expect(controlPlane.requestsFor(later)).toEqual([]);
    });

    it('reads the confirmed plans in pages, and reaches all of them', async () => {
      const user = await newUser();
      const bulk = await dataSource.query<{ id: string }[]>(
        `INSERT INTO workspaces (id, name, "ownerId")
         SELECT uuid_generate_v4(), 'bulk', $1 FROM generate_series(1, 501)
         RETURNING id`,
        [user.userId],
      );
      const ids = bulk.map((w) => w.id).sort();
      workspaceIds.push(...ids);
      const resettingIn = async (ms: number) => {
        const anchor = await dbNow(ms);
        anchor.setUTCFullYear(anchor.getUTCFullYear() - 1);
        return anchor;
      };
      await dataSource.query(
        `INSERT INTO ee_workspace_plans
           ("workspaceId", "ownerUserId", "planCode", "snapshot", "periodAnchor",
            "version", "status", "syncedAt")
         SELECT id, $2, 'free', $3, $4, 1, 'confirmed', now() FROM unnest($1::uuid[]) AS id`,
        [
          ids,
          user.userId,
          JSON.stringify({
            current: entitlements(0),
            next: null,
            nextPlanCode: null,
            nextEffectiveAt: null,
            subscription: null,
          }),
          await resettingIn(10 * 24 * 60 * 60 * 1000),
        ],
      );
      const ends = [ids[0], ids[ids.length - 1]];
      await dataSource.query(
        `UPDATE ee_workspace_plans SET "periodAnchor" = $2 WHERE "workspaceId" = ANY($1)`,
        [ends, await resettingIn(60 * 60 * 1000)],
      );
      const query = jest.spyOn(dataSource, 'query');
      controlPlane.requests.length = 0;

      await sync.refreshBeforeReset();

      const results = await Promise.all(query.mock.results.map((r) => r.value as unknown));
      const sizes = results.map((rows) => (Array.isArray(rows) ? rows.length : 0));
      expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
      for (const workspaceId of ends) {
        expect(controlPlane.requestsFor(workspaceId, 'GET')).toHaveLength(1);
      }
      await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = ANY($1)`, [ids]);
    }, 120_000);

    it('logs snapshots that could not be refreshed for 7 days', async () => {
      const workspaceId = await newWorkspace();
      await dataSource.query(
        `UPDATE ee_workspace_plans SET "syncedAt" = now() - interval '8 days'
          WHERE "workspaceId" = $1`,
        [workspaceId],
      );
      controlPlane.down = true;

      await sync.refreshBeforeReset();

      expect(loggedErrors().join()).toContain('older than 7 days');

      controlPlane.down = false;
      errorLog.mockClear();
      await sync.refreshBeforeReset();
      expect(loggedErrors().join()).not.toContain('older than 7 days');
    });
  });

  describe('POST /workspace-plan/refresh', () => {
    const owned = async () => {
      const user = await newUser();
      const workspaceId = await createFor(user);
      await confirmed(workspaceId);
      controlPlane.requests.length = 0;
      return { user, workspaceId };
    };
    const refresh = (user: TestUser, workspaceId: string) =>
      request(testApp.server)
        .post('/api/workspace-plan/refresh')
        .set(wsHeaders(user.cookie, workspaceId));

    it('shows the new plan, asking the control plane once in 30 seconds', async () => {
      const { user, workspaceId } = await owned();
      const bought = await purchase(workspaceId, 500);

      const first = await refresh(user, workspaceId).expect(200);
      await purchase(workspaceId, 900);
      const second = await refresh(user, workspaceId).expect(200);

      expect(first.body).toMatchObject({
        planCode: 'pro',
        status: 'confirmed',
        limits: { monthlyCredits: 500 },
        features: { pdfReport: true },
        periodAnchor: bought.periodAnchor,
        nextPlanCode: null,
        nextEffectiveAt: null,
        subscription: null,
      });
      expect(second.body).toEqual(first.body);
      expect(controlPlane.requestsFor(workspaceId)).toHaveLength(1);
      expect(controlPlane.requests[0].query.get('refresh')).toBe('true');
      expect((await grants(workspaceId)).at(-1)?.amount).toBe(500);
    });

    it('makes one upstream call for concurrent requests', async () => {
      const { user, workspaceId } = await owned();

      const answers = await Promise.all(
        Array.from({ length: 6 }, () => refresh(user, workspaceId)),
      );

      expect(answers.map((answer) => answer.status)).toEqual(Array(6).fill(200));
      expect(controlPlane.requestsFor(workspaceId)).toHaveLength(1);
    });

    it('shows the next entitlements once they are due', async () => {
      const { user, workspaceId } = await owned();
      controlPlane.change(workspaceId, {
        next: entitlements(5, { pdfReport: false }),
        nextPlanCode: 'starter',
        nextEffectiveAt: (await dbNow(-1_000)).toISOString(),
      });

      const { body } = await refresh(user, workspaceId).expect(200);

      expect(body).toMatchObject({
        planCode: 'starter',
        limits: { monthlyCredits: 5 },
        features: { pdfReport: false },
        nextPlanCode: null,
        nextEffectiveAt: null,
      });
    });

    it('answers with the stored plan while the control plane is down', async () => {
      const { user, workspaceId } = await owned();
      controlPlane.down = true;

      const { body } = await refresh(user, workspaceId).expect(200);

      expect(body).toMatchObject({ planCode: 'free', limits: { monthlyCredits: 1_000 } });
    });

    it('registers a workspace the control plane does not know', async () => {
      const { user, workspaceId } = await owned();
      controlPlane.plans.delete(workspaceId);

      await refresh(user, workspaceId).expect(200);

      expect(controlPlane.requestsFor(workspaceId, 'PUT')).toHaveLength(1);
    });

    it('enrols a workspace that has no plan yet', async () => {
      const { user, workspaceId } = await owned();
      for (const sql of [
        `DELETE FROM ee_workspace_plans WHERE "workspaceId" = $1`,
        `DELETE FROM ee_workspace_credit_allocations WHERE "grantId" IN
           (SELECT id FROM ee_workspace_credit_grants WHERE "workspaceId" = $1)`,
        `DELETE FROM ee_workspace_credit_grants WHERE "workspaceId" = $1`,
        `DELETE FROM ee_workspace_credit_transactions WHERE "workspaceId" = $1`,
        `DELETE FROM ee_workspace_credits WHERE "workspaceId" = $1`,
      ]) {
        await dataSource.query(sql, [workspaceId]);
      }
      controlPlane.plans.delete(workspaceId);
      controlPlane.owners.delete(workspaceId);

      const { body } = await refresh(user, workspaceId).expect(200);

      expect(body).toMatchObject({ planCode: 'free', status: 'confirmed' });
      expect(await grants(workspaceId)).toHaveLength(1);
    });

    /** As if the workspace had been created before control plane mode. */
    const fromBeforeTheMode = async (workspaceId: string) => {
      await forgetCredits(dataSource, workspaceId);
      await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = $1`, [
        workspaceId,
      ]);
      controlPlane.plans.delete(workspaceId);
      controlPlane.owners.delete(workspaceId);
    };

    /**
     * The cron reaches it in a later run (200 a run): does nothing when the
     * workspace was enrolled already.
     */
    const enrolledLater = async (workspaceId: string) => {
      await dataSource.transaction((manager) =>
        plans.provision(manager, workspaceId, { existing: true }),
      );
      await plans.register(workspaceId);
    };

    it('reports an older workspace that is not enrolled yet before a newer one', async () => {
      const user = await newUser();
      const older = await createFor(user);
      await confirmed(older);
      const newer = await createFor(user);
      await confirmed(newer);
      await fromBeforeTheMode(older);
      await fromBeforeTheMode(newer);

      await refresh(user, newer).expect(200);
      await enrolledLater(older);

      expect({ older: await available(older), newer: await available(newer) }).toEqual({
        older: 1_000,
        newer: 0,
      });
    });

    it('gives a new workspace nothing while an older one is not enrolled yet', async () => {
      const user = await newUser();
      const older = await createFor(user);
      await confirmed(older);
      await fromBeforeTheMode(older);

      const newer = await createFor(user);
      expect(await grants(newer)).toEqual([]);
      await confirmed(newer);
      await enrolledLater(older);

      expect({ older: await available(older), newer: await available(newer) }).toEqual({
        older: 1_000,
        newer: 0,
      });
    });

    it('refuses a member of another workspace', async () => {
      const { workspaceId } = await owned();
      const stranger = await newUser();
      await createFor(stranger);
      controlPlane.requests.length = 0;

      await refresh(stranger, workspaceId).expect(403);

      expect(controlPlane.requestsFor(workspaceId)).toEqual([]);
    });
  });

  describe('CE mode', () => {
    let ce: TestApp;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(CONTROL_PLANE_MODE)
        .useValue(new ControlPlaneMode(false))
        .compile();
      const app = moduleRef.createNestApplication<NestNodeApplication>(createHttpAdapter(), {
        bodyParser: false,
        logger: false,
      });
      configureApp(app);
      await app.init();
      stopScheduledWork(app);
      ce = { app, server: app.getHttpServer(), dataSource };
    });

    afterAll(async () => {
      if (ce) await closeTestApp(ce.app);
    });

    it('calls nothing and writes no plan or credit row', async () => {
      const user = await createUser(ce.server, { name: 'E2E CE' });
      userIds.push(user.userId);
      const count = async () => {
        const [rows] = await dataSource.query<Record<string, string>[]>(
          `SELECT (SELECT COUNT(*) FROM ee_workspace_plans) AS plans,
                  (SELECT COUNT(*) FROM ee_workspace_credits) AS accounts`,
        );
        return rows;
      };
      const before = await count();

      const { id } = await createWorkspace(ce.server, user);
      workspaceIds.push(id);
      const ceSync = ce.app.get(WorkspacePlanSync, { strict: false });
      const lock = jest.spyOn(RedisLockService.current, 'withLock');
      await ceSync.syncPlans();
      await ceSync.refreshBeforeReset();

      expect(lock).not.toHaveBeenCalled();
      expect(await count()).toEqual(before);
      expect(controlPlane.requests).toEqual([]);
      await request(ce.server)
        .post('/api/workspace-plan/refresh')
        .set(wsHeaders(user.cookie, id))
        .expect(404);
    });
  });
});
