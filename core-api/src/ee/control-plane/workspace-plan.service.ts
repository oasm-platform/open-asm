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
import { DataSource, type EntityManager } from 'typeorm';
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
import { effectivePlan, nextAnchor } from './plan-rules';
import { WorkspacePlan } from './workspace-plan.entity';

/** One upstream refresh per workspace in this window, across replicas. */
const REFRESH_WINDOW_MS = 30_000;
/** Revoking settles first, which may open one more period. */
const MAX_REVOKE_ROUNDS = 5;
const REVOKE_REASON = 'Revoked by the control plane';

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
   * a deleted one is still to be reported: the control plane decides then.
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
       -- Deleted, and the control plane does not know yet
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
      // Without a default plan the confirmed plan echoes `anchor` back; an
      // account anchored just before it still takes that as a new period and
      // grants the credits it could not be given here
      periodAnchor: defaultPlan ? anchor : new Date(anchor.getTime() - 1),
      actorId: null,
      manager,
    });
  }

  /** Reports the workspace and its owner, and applies the answer. Repeatable. */
  async register(workspaceId: string): Promise<void> {
    const [known] = await this.dataSource.query<{ ownerId: string; periodAnchor: Date }[]>(
      `SELECT w."ownerId", p."periodAnchor" FROM ee_workspace_plans p
         JOIN workspaces w ON w.id = p."workspaceId"
        WHERE p."workspaceId" = $1`,
      [workspaceId],
    );
    if (!known) return;

    const plan = await this.client.registerWorkspace(workspaceId, {
      ownerUserId: known.ownerId,
      periodAnchor: known.periodAnchor,
    });
    await this.apply(plan);
    await this.dataSource
      .getRepository(WorkspacePlan)
      .update({ workspaceId }, { ownerUserId: known.ownerId });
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
      .update({ workspaceId }, { status: 'pending' });
  }

  /**
   * Stores a newer version of a plan and passes its allowance to the credits.
   *
   * A revocation mark runs in three steps, because `revokeGrant` commits on its
   * own: revoke, save, revoke again (saving settles under the old allowance,
   * which may open a period from before the mark), and only then store the
   * mark. A crash before that leaves the stored mark behind the plan's, so the
   * next sync repeats the revocation, even for the same version; revoked grants
   * are skipped, and grants from the mark on are never touched.
   */
  async apply(plan: WorkspacePlanSnapshot): Promise<void> {
    const { workspaceId } = plan;
    const version = BigInt(plan.version);
    const known = await this.dataSource
      .getRepository(WorkspacePlan)
      .findOneBy({ workspaceId });
    if (!known || version < BigInt(known.version)) return;

    const mark = plan.revokePlanCreditsIssuedBefore;
    const owed =
      mark && (!known.creditsRevokedBefore || mark > known.creditsRevokedBefore) ? mark : null;
    if (owed) await this.revokePlanGrants(workspaceId, owed);

    const saved = await this.dataSource.transaction((manager) =>
      this.save(manager, plan, owed !== null),
    );
    if (!saved || !owed) return;

    await this.revokePlanGrants(workspaceId, owed);
    await this.dataSource.query(
      `UPDATE ee_workspace_plans
          SET "creditsRevokedBefore" = $2, status = 'confirmed'
        WHERE "workspaceId" = $1 AND "version" = $3
          AND ("creditsRevokedBefore" IS NULL OR "creditsRevokedBefore" <= $2)`,
      [workspaceId, owed, version.toString()],
    );
  }

  /** False when nothing may be saved: the row moved on or the workspace is gone. */
  private async save(
    manager: EntityManager,
    plan: WorkspacePlanSnapshot,
    owesRevocation: boolean,
  ): Promise<boolean> {
    const { workspaceId } = plan;
    const version = BigInt(plan.version);
    const row = await manager.findOne(WorkspacePlan, {
      where: { workspaceId },
      lock: { mode: 'for_no_key_update' },
    });
    if (!row || version < BigInt(row.version)) return false;
    const workspace = await manager.query<unknown[]>(
      `SELECT 1 FROM workspaces WHERE id = $1 FOR KEY SHARE`,
      [workspaceId],
    );
    if (workspace.length === 0) return false;

    const now = await databaseNow(manager);
    // Stays `pending` until the revocation is done, so the cron returns to it
    const status = owesRevocation ? 'pending' : 'confirmed';
    if (version === BigInt(row.version)) {
      await manager.update(WorkspacePlan, { workspaceId }, { status, syncedAt: now });
      return true;
    }

    const { anchor, refused } = nextAnchor(row.periodAnchor, plan.periodAnchor, now);
    if (refused) {
      this.logger.error(
        `Kept the period anchor of workspace ${workspaceId}: the control plane sent one ${refused}`,
      );
    }
    const snapshot = toSnapshot(plan);
    const effective = effectivePlan({ planCode: plan.planCode, snapshot }, now);
    const allow = (monthlyAllowance: number) =>
      this.credits.setAllowance({
        workspaceId,
        monthlyAllowance,
        periodAnchor: anchor,
        actorId: null,
        manager,
      });
    const { monthlyCredits } = effective.entitlements.limits;
    await allow(monthlyCredits);
    // Same anchor, so it only counts from the next reset
    const upcoming = effective.next?.limits.monthlyCredits;
    if (upcoming !== undefined && upcoming !== monthlyCredits) await allow(upcoming);

    await manager.update(
      WorkspacePlan,
      { workspaceId },
      {
        planCode: plan.planCode,
        snapshot,
        periodAnchor: anchor,
        version: version.toString(),
        status,
        syncedAt: now,
      },
    );
    return true;
  }

  /** Takes what is left of the plan grants issued before `mark`. */
  private async revokePlanGrants(workspaceId: string, mark: Date): Promise<void> {
    for (let round = 0; round < MAX_REVOKE_ROUNDS; round++) {
      // Spent grants too: a later refund must not bring their credits back
      const grants = await this.credits.listGrants(workspaceId, {
        category: 'plan',
        includeClosed: true,
      });
      const now = await databaseNow(this.dataSource.manager);
      const revocable = grants.filter(
        (grant) => grant.revokedAt === null && grant.startsAt < mark && grant.expiresAt > now,
      );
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
    if (!row) throw new NotFoundError();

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
      select: { id: true, settings: true },
    });
    return config?.settings[CONTROL_PLANE_SETTINGS_SECTION]?.defaultPlan as
      | DefaultPlan
      | undefined;
  }
}
