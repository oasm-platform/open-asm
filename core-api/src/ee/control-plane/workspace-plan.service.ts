/**
 * The core's copy of each workspace's plan, and what it gives the credits.
 *
 * Lock order, in every transaction: the plan row, then the workspace row
 * (`FOR KEY SHARE`), then the credit account (inside `setAllowance`). Debits
 * and revocations lock the account only and a workspace deletion goes from the
 * workspace to the account, so none of them can deadlock with this. No control
 * plane call happens inside a transaction.
 */
import { NotFoundError } from '@/common/errors/domain.errors';
import { SystemConfig } from '@/modules/admin/system-configs/entities/system-config.entity';
import { WORKSPACE_CREDITS_PORT } from '@/modules/workspace-credits/workspace-credits.port';
import type { WorkspaceCreditsPort } from '@/modules/workspace-credits/workspace-credits.port';
import type {
  WorkspacePlanPort,
  WorkspacePlanView,
} from '@/modules/workspace-plan/workspace-plan.port';
import { RedisService } from '@/services/redis/redis.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { DataSource, Not, type EntityManager } from 'typeorm';
import { CONTROL_PLANE_MODE, CONTROL_PLANE_SETTINGS_SECTION } from './control-plane-mode';
import type { ControlPlaneMode } from './control-plane-mode';
import {
  ControlPlaneClient,
  ControlPlaneResponseError,
  ControlPlaneUnavailableError,
  type DefaultPlan,
  type Entitlements,
  type WorkspacePlanSnapshot,
} from './control-plane.client';
import { effectivePlan, isRevocable, nextAnchor, upcomingAllowance } from './plan-rules';
import { WorkspacePlan } from './workspace-plan.entity';

/** One upstream refresh per workspace in this window, across replicas. */
const REFRESH_WINDOW_MS = 30_000;
const MAX_REVOKE_ROUNDS = 5;
/** Members see it in their history. */
const REVOKE_REASON = 'Plan changed';

/**
 * The newest version a row has taken, applied in full or deferred: an answer
 * older than it is stale.
 */
const takenVersion = ({ version, snapshot }: WorkspacePlan): bigint =>
  BigInt(snapshot.deferredVersion ?? version);

/** What telling the control plane about a workspace takes. */
export interface Registration {
  workspaceId: string;
  ownerUserId: string;
  periodAnchor: Date;
}

/** A deleted workspace the control plane has not been told about yet. */
export interface Deletion extends Registration {
  /** 0 while no answer about the workspace was ever applied. */
  version: string;
}

const toSnapshot = (plan: WorkspacePlanSnapshot): WorkspacePlan['snapshot'] => ({
  current: plan.current,
  next: plan.next,
  nextPlanCode: plan.nextPlanCode,
  nextEffectiveAt: plan.nextEffectiveAt?.toISOString() ?? null,
  subscription: plan.subscription && {
    ...plan.subscription,
    currentPeriodEnd: plan.subscription.currentPeriodEnd?.toISOString() ?? null,
  },
});

/** The database clock, with millisecond precision. */
export const databaseNow = async (manager: EntityManager): Promise<Date> => {
  const [{ now }] = await manager.query<{ now: Date }[]>(
    `SELECT date_trunc('milliseconds', clock_timestamp()) AS "now"`,
  );
  return now;
};

/** Plans of workspaces in control plane mode. */
@Injectable()
export class WorkspacePlanService implements WorkspacePlanPort {
  private readonly logger = new Logger(WorkspacePlanService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly client: ControlPlaneClient,
    private readonly redis: RedisService,
    @Inject(CONTROL_PLANE_MODE) private readonly mode: ControlPlaneMode,
    @Inject(WORKSPACE_CREDITS_PORT) private readonly credits: WorkspaceCreditsPort,
  ) {}

  isEnabled(): boolean {
    return true;
  }

  /** False when the mode is kept on by the database without the `.env`. */
  canReachControlPlane(): boolean {
    return !!this.mode.apiUrl && !!this.mode.secret;
  }

  /**
   * Gives a workspace without a plan row its `pending` one and the credits of
   * the stored default plan, inside the caller's transaction. Only one
   * workspace of an owner gets them: the only one when it is being created, the
   * oldest when it is `existing` from before control plane mode. None does while
   * a deleted workspace of the owner still has its row (to be reported, or its
   * tombstone), so deleting and creating again earns nothing before the control
   * plane has said so.
   */
  async provision(
    manager: EntityManager,
    workspaceId: string,
    { existing }: { existing: boolean },
  ): Promise<void> {
    const [workspace] = await manager.query<{ ownerId: string }[]>(
      `SELECT "ownerId" FROM workspaces WHERE id = $1 FOR KEY SHARE`,
      [workspaceId],
    );
    if (!workspace) return;
    // One at a time per owner, so concurrent creations cannot both get credits
    await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `ee:free-plan:${workspace.ownerId}`,
    ]);

    const others = await manager.query<unknown[]>(
      `SELECT 1 FROM workspaces w
         JOIN workspaces o ON o."ownerId" = w."ownerId" AND o.id <> w.id
        WHERE w.id = $1
          AND (NOT $2::boolean OR (o."createdAt", o.id) < (w."createdAt", w.id))
        UNION ALL
       -- Deleted, reported or not
       SELECT 1 FROM ee_workspace_plans p
        WHERE p."ownerUserId" = $3
          AND NOT EXISTS (SELECT 1 FROM workspaces g WHERE g.id = p."workspaceId")
        LIMIT 1`,
      [workspaceId, existing, workspace.ownerId],
    );
    const defaultPlan = await this.storedDefaultPlan(manager);
    const monthlyCredits = others.length
      ? 0
      : (defaultPlan?.entitlements.limits.monthlyCredits ?? 0);
    const anchor = await databaseNow(manager);
    const current: Entitlements = {
      limits: { ...defaultPlan?.entitlements.limits, monthlyCredits },
      features: defaultPlan?.entitlements.features ?? {},
    };
    const snapshot: WorkspacePlan['snapshot'] = {
      current,
      next: null,
      nextPlanCode: null,
      nextEffectiveAt: null,
      subscription: null,
    };

    const inserted = await manager.query<unknown[]>(
      `INSERT INTO ee_workspace_plans
         ("workspaceId", "ownerUserId", "planCode", "snapshot", "periodAnchor", "version", "status")
       VALUES ($1, $2, $3, $4, $5, 0, 'pending')
       ON CONFLICT ("workspaceId") DO NOTHING
       RETURNING "workspaceId"`,
      [
        workspaceId,
        workspace.ownerId,
        defaultPlan?.planCode ?? '',
        JSON.stringify(snapshot),
        anchor,
      ],
    );
    if (inserted.length === 0) return;

    await this.credits.setAllowance({
      workspaceId,
      monthlyAllowance: monthlyCredits,
      // The confirmed plan echoes `anchor` back. With nothing granted here, an
      // account anchored just before it still takes that as a new period and
      // grants at once what the control plane allows
      periodAnchor: monthlyCredits > 0 ? anchor : new Date(anchor.getTime() - 1),
      actorId: null,
      manager,
    });
  }

  /**
   * Reports the workspace and its owner, and applies the answer. Repeatable.
   *
   * The control plane gives the free allowance to whoever it hears of first, so
   * it first hears of the owner's deletions and older unregistered workspaces,
   * those not enrolled yet included; a failure there leaves this one unreported.
   * No lock is needed: every caller does the same first, and every step is safe
   * to repeat.
   */
  async register(workspaceId: string): Promise<void> {
    const [known] = await this.dataSource.query<Registration[]>(
      `SELECT p."workspaceId", w."ownerId" AS "ownerUserId", p."periodAnchor"
         FROM ee_workspace_plans p
         JOIN workspaces w ON w.id = p."workspaceId"
        WHERE p."workspaceId" = $1`,
      [workspaceId],
    );
    if (!known) return;

    for (const gone of await this.unreportedDeletions(known.ownerUserId)) {
      await this.reportDeletion(gone);
    }
    await this.enrolOlder(workspaceId);
    const older = await this.dataSource.query<Registration[]>(
      `SELECT p."workspaceId", w."ownerId" AS "ownerUserId", p."periodAnchor"
         FROM workspaces mine
         JOIN workspaces w ON w."ownerId" = mine."ownerId"
          AND (w."createdAt", w.id) < (mine."createdAt", mine.id)
         JOIN ee_workspace_plans p ON p."workspaceId" = w.id
        WHERE mine.id = $1 AND p.status = 'pending' AND p."version" = 0
        ORDER BY w."createdAt", w.id`,
      [workspaceId],
    );
    for (const registration of [...older, known]) await this.report(registration);
  }

  /**
   * Gives the owner's older workspaces without a plan row theirs, oldest first:
   * from before the mode and not reached by the cron yet, so that the oldest
   * still holds the free allowance and is the one reported first.
   */
  private async enrolOlder(workspaceId: string): Promise<void> {
    const missing = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT w.id AS "workspaceId"
         FROM workspaces mine
         JOIN workspaces w ON w."ownerId" = mine."ownerId"
          AND (w."createdAt", w.id) < (mine."createdAt", mine.id)
        WHERE mine.id = $1
          AND NOT EXISTS (SELECT 1 FROM ee_workspace_plans p WHERE p."workspaceId" = w.id)
        ORDER BY w."createdAt", w.id`,
      [workspaceId],
    );
    for (const older of missing) {
      await this.dataSource.transaction((manager) =>
        this.provision(manager, older.workspaceId, { existing: true }),
      );
    }
  }

  /**
   * Deleted workspaces still to be reported, of one owner or of all, in random
   * order so that failing ones cannot starve the rest.
   */
  unreportedDeletions(ownerUserId: string | null, limit: number | null = null): Promise<Deletion[]> {
    return this.dataSource.query<Deletion[]>(
      `SELECT p."workspaceId", p."ownerUserId", p."periodAnchor", p."version"
         FROM ee_workspace_plans p
        WHERE p.status <> 'deleted'
          AND ($1::uuid IS NULL OR p."ownerUserId" = $1)
          AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = p."workspaceId")
        ORDER BY random()
        LIMIT $2`,
      [ownerUserId, limit],
    );
  }

  /**
   * Tells the control plane a workspace is gone, introducing one it may never
   * have heard of first, then keeps the row as a tombstone.
   */
  async reportDeletion(gone: Deletion): Promise<void> {
    const { workspaceId, ownerUserId, periodAnchor, version } = gone;
    if (version === '0') await this.put({ workspaceId, ownerUserId, periodAnchor });
    await this.client.deleteWorkspace(workspaceId);
    // `syncedAt` dates the report, which the purge counts from
    await this.dataSource.query(
      `UPDATE ee_workspace_plans SET status = 'deleted', "syncedAt" = clock_timestamp()
        WHERE "workspaceId" = $1 AND status <> 'deleted'`,
      [workspaceId],
    );
  }

  private async report({ workspaceId, ownerUserId, periodAnchor }: Registration): Promise<void> {
    const { plan, reopened } = await this.put({ workspaceId, ownerUserId, periodAnchor });
    // Deleted and reported meanwhile: the control plane has it again
    if (reopened) return;
    // Its deletion may have been reported before this `PUT`, or be under way
    if (!(await this.workspaceExists(workspaceId))) {
      await this.client.deleteWorkspace(workspaceId);
      return;
    }
    await this.apply(plan);
    await this.dataSource
      .getRepository(WorkspacePlan)
      .update({ workspaceId }, { ownerUserId });
  }

  /**
   * The `PUT` of a workspace. It reopens a tombstone even when the answer is
   * lost: it may have arrived after the `DELETE`, which can be sent again.
   */
  private async put({
    workspaceId,
    ownerUserId,
    periodAnchor,
  }: Registration): Promise<{ plan: WorkspacePlanSnapshot; reopened: boolean }> {
    let plan: WorkspacePlanSnapshot;
    let reopened = false;
    try {
      plan = await this.client.registerWorkspace(workspaceId, { ownerUserId, periodAnchor });
    } finally {
      reopened = await this.reopen(workspaceId);
    }
    return { plan, reopened };
  }

  /**
   * Undoes a tombstone after a `PUT` about its workspace, so that the deletion
   * is reported again. False when there was none.
   */
  private async reopen(workspaceId: string): Promise<boolean> {
    const { affected } = await this.dataSource
      .getRepository(WorkspacePlan)
      .update({ workspaceId, status: 'deleted' }, { status: 'pending' });
    return !!affected;
  }

  /** Fetches the plan of a workspace and applies it. */
  async sync(workspaceId: string, options: { refresh?: boolean } = {}): Promise<void> {
    const plan = await this.client.getWorkspacePlan(workspaceId, options);
    if (plan) await this.apply(plan);
    else await this.register(workspaceId);
  }

  /** Leaves the workspace to the cron, which retries `pending` rows. */
  async markPending(workspaceId: string): Promise<void> {
    await this.dataSource
      .getRepository(WorkspacePlan)
      .update({ workspaceId, status: Not('deleted') }, { status: 'pending' });
  }

  /**
   * Stores a newer version of a plan and passes its allowance to the credits.
   *
   * A revocation mark runs in three steps, because `revokeGrant` commits on its
   * own: revoke, save, revoke again (saving settles under the old allowance,
   * which may open a period from before the mark), and only then store the
   * mark. A crash before that leaves the stored mark behind the plan's, so the
   * next sync repeats the revocation, even for the same version; revoked grants
   * are skipped. The mark is not stored either while the plan's anchor is still
   * to be taken, that of a newer deferred one included, so that taking it
   * revokes once more.
   */
  async apply(plan: WorkspacePlanSnapshot): Promise<void> {
    const { workspaceId } = plan;
    const version = BigInt(plan.version);
    // A deleted workspace has no credits left to move
    const known = await this.liveRow(workspaceId);
    if (!known || version < takenVersion(known)) return;

    const mark = plan.revokePlanCreditsIssuedBefore;
    const owed =
      mark && (!known.creditsRevokedBefore || mark > known.creditsRevokedBefore) ? mark : null;
    if (owed) await this.revokePlanGrants(plan, owed);

    const saved = await this.dataSource.transaction((manager) =>
      this.save(manager, plan, owed !== null),
    );
    if (saved === 'stale' || !owed) return;

    await this.revokePlanGrants(plan, owed);
    if (saved === 'deferred') return;
    await this.dataSource.query(
      `UPDATE ee_workspace_plans
          SET "creditsRevokedBefore" = $2, status = 'confirmed'
        WHERE "workspaceId" = $1 AND "version" = $3
          AND "snapshot"->>'deferredVersion' IS NULL
          AND ("creditsRevokedBefore" IS NULL OR "creditsRevokedBefore" <= $2)`,
      [workspaceId, owed, version.toString()],
    );
  }

  /** The plan row of a workspace that still exists. */
  private async liveRow(workspaceId: string): Promise<WorkspacePlan | null> {
    if (!(await this.workspaceExists(workspaceId))) return null;
    return this.dataSource.getRepository(WorkspacePlan).findOneBy({ workspaceId });
  }

  private async workspaceExists(workspaceId: string): Promise<boolean> {
    const found = await this.dataSource.query<unknown[]>(
      `SELECT 1 FROM workspaces WHERE id = $1`,
      [workspaceId],
    );
    return found.length > 0;
  }

  /**
   * `stale` when nothing may be saved: the row moved on or the workspace is
   * gone. `deferred` when all but the anchor was taken, which leaves the row
   * `pending` on its old version, so that a later sync applies this one again;
   * the snapshot keeps its version, which older answers are stale against.
   */
  private async save(
    manager: EntityManager,
    plan: WorkspacePlanSnapshot,
    owesRevocation: boolean,
  ): Promise<'stored' | 'deferred' | 'stale'> {
    const { workspaceId } = plan;
    const version = BigInt(plan.version);
    const row = await manager.findOne(WorkspacePlan, {
      where: { workspaceId },
      lock: { mode: 'for_no_key_update' },
    });
    if (!row || version < takenVersion(row)) return 'stale';
    const workspace = await manager.query<unknown[]>(
      `SELECT 1 FROM workspaces WHERE id = $1 FOR KEY SHARE`,
      [workspaceId],
    );
    if (workspace.length === 0) return 'stale';

    const now = await databaseNow(manager);
    // Stays `pending` until the revocation is done, so the cron returns to it
    const status = owesRevocation ? 'pending' : 'confirmed';
    if (version === BigInt(row.version)) {
      await manager.update(WorkspacePlan, { workspaceId }, { status, syncedAt: now });
      return 'stored';
    }

    const { anchor, refused, retry } = nextAnchor(row.periodAnchor, plan.periodAnchor, now);
    if (refused) {
      this.logger.error(
        `Kept the period anchor of workspace ${workspaceId}: the control plane sent one ${refused}`,
      );
    }
    const snapshot = toSnapshot(plan);
    const received = { planCode: plan.planCode, snapshot };
    const allow = (monthlyAllowance: number, includeDuePeriod = false) =>
      this.credits.setAllowance({
        workspaceId,
        monthlyAllowance,
        includeDuePeriod,
        periodAnchor: anchor,
        actorId: null,
        manager,
      });
    const { monthlyCredits } = effectivePlan(received, now).entitlements.limits;
    // On the same anchor, a period which is due but not opened takes what applies
    // now. A new anchor opens its own period
    await allow(monthlyCredits, !retry && anchor.getTime() === row.periodAnchor.getTime());
    // Same anchor, so it only counts from the next reset. A change further off
    // is left to `applySchedule`
    const upcoming = upcomingAllowance(received, anchor, now);
    if (upcoming !== monthlyCredits) await allow(upcoming);

    await manager.update(
      WorkspacePlan,
      { workspaceId },
      {
        planCode: plan.planCode,
        snapshot: retry ? { ...snapshot, deferredVersion: version.toString() } : snapshot,
        periodAnchor: anchor,
        ...(!retry && { version: version.toString() }),
        status: retry ? 'pending' : status,
        syncedAt: now,
      },
    );
    return retry ? 'deferred' : 'stored';
  }

  /**
   * Passes the credits a change announced in the stored plan, once the period
   * before it has begun: the version does not change again for it. Needs no
   * control plane and is repeatable. Once the change is due, a period not yet
   * opened takes it too.
   */
  async applySchedule(workspaceId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const row = await manager.findOne(WorkspacePlan, {
        where: { workspaceId },
        lock: { mode: 'for_no_key_update' },
      });
      if (!row) return;
      const workspace = await manager.query<unknown[]>(
        `SELECT 1 FROM workspaces WHERE id = $1 FOR KEY SHARE`,
        [workspaceId],
      );
      if (workspace.length === 0) return;

      const now = await databaseNow(manager);
      await this.credits.setAllowance({
        workspaceId,
        monthlyAllowance: upcomingAllowance(row, row.periodAnchor, now),
        // No change is left to come once this one is due
        includeDuePeriod: effectivePlan(row, now).next === null,
        actorId: null,
        manager,
      });
    });
  }

  /**
   * Takes what is left of the plan grants `mark` revokes (`isRevocable`). The
   * anchor is the later of the stored and the received one: the one the
   * credits have, or are about to get.
   */
  private async revokePlanGrants(plan: WorkspacePlanSnapshot, mark: Date): Promise<void> {
    const { workspaceId, planCode } = plan;
    const snapshot = toSnapshot(plan);

    // Revoking settles first, which may open a period: look again until none is left
    for (let round = 0; round < MAX_REVOKE_ROUNDS; round++) {
      // Spent grants too: a later refund must not bring their credits back
      const grants = await this.credits.listGrants(workspaceId, {
        category: 'plan',
        includeClosed: true,
      });
      // Read after the grants, so an anchor saved along with one of them is seen
      const row = await this.liveRow(workspaceId);
      // A newer version revokes for itself
      if (!row || takenVersion(row) > BigInt(plan.version)) return;

      const now = await databaseNow(this.dataSource.manager);
      const rule = {
        mark,
        now,
        anchor: plan.periodAnchor > row.periodAnchor ? plan.periodAnchor : row.periodAnchor,
        allowance: effectivePlan({ planCode, snapshot }, now).entitlements.limits.monthlyCredits,
      };
      const revocable = grants.filter((grant) => isRevocable(grant, rule));
      if (revocable.length === 0) return;

      for (const { id: grantId } of revocable) {
        await this.credits.revokeGrant({
          workspaceId,
          grantId,
          reason: REVOKE_REASON,
          actorId: null,
        });
      }
    }
    throw new Error(`Plan credits of workspace ${workspaceId} could not all be revoked`);
  }

  /**
   * Asks the control plane again, at most once per window. Answers with the
   * stored plan when it cannot be reached.
   */
  async refresh(workspaceId: string): Promise<WorkspacePlanView> {
    const rows = this.dataSource.getRepository(WorkspacePlan);
    if (!(await rows.existsBy({ workspaceId }))) {
      await this.dataSource.transaction((manager) =>
        this.provision(manager, workspaceId, { existing: true }),
      );
    }

    if (this.canReachControlPlane() && (await this.claimRefresh(workspaceId))) {
      try {
        await this.sync(workspaceId, { refresh: true });
      } catch (error) {
        if (error instanceof ControlPlaneResponseError) {
          this.logger.error(`Workspace ${workspaceId}: ${error.message}`);
        } else if (error instanceof ControlPlaneUnavailableError) {
          this.logger.warn(`Workspace ${workspaceId}: ${error.message}`);
        } else {
          throw error;
        }
      }
    }
    return this.view(workspaceId);
  }

  /** The stored plan as it applies at `at`, by default the database time. */
  async view(workspaceId: string, at?: Date): Promise<WorkspacePlanView> {
    const row = await this.dataSource.getRepository(WorkspacePlan).findOneBy({ workspaceId });
    if (!row || row.status === 'deleted') throw new NotFoundError();

    const effective = effectivePlan(row, at ?? (await databaseNow(this.dataSource.manager)));
    const { subscription } = row.snapshot;
    return {
      planCode: effective.planCode || null,
      status: row.status,
      features: effective.entitlements.features,
      limits: effective.entitlements.limits,
      periodAnchor: row.periodAnchor,
      nextPlanCode: effective.nextPlanCode,
      nextEffectiveAt: effective.nextEffectiveAt,
      subscription: subscription && {
        ...subscription,
        currentPeriodEnd: subscription.currentPeriodEnd
          ? new Date(subscription.currentPeriodEnd)
          : null,
      },
      syncedAt: row.syncedAt,
    };
  }

  private async claimRefresh(workspaceId: string): Promise<boolean> {
    const claimed = await this.redis.client.set(
      `ee:workspace-plan:refresh:${workspaceId}`,
      '1',
      'PX',
      REFRESH_WINDOW_MS,
      'NX',
    );
    return claimed === 'OK';
  }

  /** The default plan the cron last stored; only the cron writes it. */
  private async storedDefaultPlan(manager: EntityManager): Promise<DefaultPlan | undefined> {
    // Read on the caller's connection: it is inside a transaction
    const config = await manager.findOne(SystemConfig, {
      where: {},
      order: { createdAt: 'ASC', id: 'ASC' },
      select: { id: true, createdAt: true, settings: true },
    });
    return config?.settings[CONTROL_PLANE_SETTINGS_SECTION]?.defaultPlan as
      | DefaultPlan
      | undefined;
  }
}
