/**
 * When the control plane is asked about workspace plans: after a workspace is
 * created, every 5 minutes, and before credit periods reset. All of it is idle
 * while control plane mode is off.
 */
import { SystemConfigsService } from '@/modules/admin/system-configs/system-configs.service';
import {
  WORKSPACE_CREATING_EVENT,
  WORKSPACE_INITIALIZING_EVENT,
  type WorkspaceCreatingEvent,
  type WorkspaceInitializingEvent,
} from '@/modules/workspaces/workspace.events';
import { Lock } from '@/services/redis/lock.decorator';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { periodAt } from '../workspace-credits/domain/credit-period';
import { CONTROL_PLANE_MODE, CONTROL_PLANE_SETTINGS_SECTION } from './control-plane-mode';
import type { ControlPlaneMode } from './control-plane-mode';
import { ControlPlaneClient, ControlPlaneUnavailableError } from './control-plane.client';
import { databaseNow, WorkspacePlanService } from './workspace-plan.service';

/** Workspaces one step takes per run. */
const BATCH = 200;
/** Confirmed plans the hourly cron reads at a time. */
const PLAN_PAGE = 500;
const FIRST_UUID = '00000000-0000-0000-0000-000000000000';
const LAST_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const CHANGES_PAGE = 100;
/**
 * A step takes no new workspace after this long. One workspace can still be
 * several calls (a registration first reports its owner's deletions and older
 * workspaces), so a run has no strict bound; should one outlast the lock below,
 * a second replica only repeats calls that are safe to repeat.
 */
const STEP_BUDGET_MS = 40_000;
const LOCK_TTL_MS = 15 * 60_000;
const RESET_AHEAD_MS = 2 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Unchanged plans are fetched again after this, well before they count as stale. */
const REFETCH_AFTER_MS = 6 * DAY_MS;
const STALE_AFTER_DAYS = 7;

@Injectable()
export class WorkspacePlanSync {
  private readonly logger = new Logger(WorkspacePlanSync.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly client: ControlPlaneClient,
    private readonly plans: WorkspacePlanService,
    private readonly systemConfigs: SystemConfigsService,
    @Inject(CONTROL_PLANE_MODE) private readonly mode: ControlPlaneMode,
  ) {}

  /** In the creation's transaction: no workspace exists unmetered. */
  @OnEvent(WORKSPACE_CREATING_EVENT, { promisify: true, suppressErrors: false })
  async onWorkspaceCreating({ workspaceId, manager }: WorkspaceCreatingEvent): Promise<void> {
    if (!this.mode.enabled) return;
    await this.plans.provision(manager, workspaceId, { existing: false });
  }

  /** Committed by now. Not awaited: creation never waits for the control plane. */
  @OnEvent(WORKSPACE_INITIALIZING_EVENT)
  onWorkspaceInitializing({ workspaceId }: WorkspaceInitializingEvent): void {
    if (!this.mode.enabled || !this.plans.canReachControlPlane()) return;
    void this.attempt(`workspace ${workspaceId}`, () => this.plans.register(workspaceId));
  }

  /**
   * The default plan, changed plans, deletions, unconfirmed and unregistered
   * workspaces, and new owners. Whatever fails is retried by a later run.
   */
  @Cron('*/5 * * * *')
  async syncPlans(): Promise<void> {
    // Before the lock: without the mode, Redis is not touched
    if (this.mode.enabled) await this.syncLocked();
  }

  /**
   * Fetches the plans whose credits reset soon, in case their quota changed,
   * and those not fetched for days; logs the ones that stay stale.
   */
  @Cron('0 * * * *')
  async refreshBeforeReset(): Promise<void> {
    if (this.mode.enabled) await this.refreshLocked();
  }

  @Lock('cron:ee-workspace-plans-sync', { ttl: LOCK_TTL_MS })
  private async syncLocked(): Promise<void> {
    const reachable = this.plans.canReachControlPlane();

    // First, so that the workspaces enrolled next get its credits
    if (reachable) await this.attempt('default plan', () => this.fetchDefaultPlan());
    const enrolled = await this.enrol();
    // Before any call: a period about to open must have its allowance
    await this.attempt('scheduled changes', () => this.applySchedules());
    await this.attempt('tombstones', () => this.purgeTombstones());
    if (!reachable) return;
    await this.attempt('plan changes', () => this.applyChanges());
    // Before the registrations: a deletion frees or keeps the owner's allowance
    await this.attempt('deletions', () => this.reportDeletions());
    await this.attempt('pending plans', () => this.retryPending(enrolled));
    await this.attempt('owners', () => this.reportOwners());
  }

  @Lock('cron:ee-workspace-plans-reset', { ttl: LOCK_TTL_MS })
  private async refreshLocked(): Promise<void> {
    await this.attempt('scheduled changes', () => this.applySchedules());
    if (this.plans.canReachControlPlane()) {
      const now = await databaseNow(this.dataSource.manager);
      await this.refreshResetting(now);
      const aged = await this.dataSource.query<{ workspaceId: string }[]>(
        `SELECT p."workspaceId" FROM ee_workspace_plans p
           JOIN workspaces w ON w.id = p."workspaceId"
          WHERE p.status = 'confirmed' AND (p."syncedAt" IS NULL OR p."syncedAt" < $1)
          ORDER BY p."syncedAt" NULLS FIRST
          LIMIT $2`,
        [new Date(now.getTime() - REFETCH_AFTER_MS), BATCH],
      );
      await this.each(aged, ({ workspaceId }) => this.plans.sync(workspaceId));
    }

    const [{ count }] = await this.dataSource.query<{ count: number }[]>(
      `SELECT COUNT(*)::int AS count FROM ee_workspace_plans p
         JOIN workspaces w ON w.id = p."workspaceId"
        WHERE COALESCE(p."syncedAt", p."periodAnchor") < now() - make_interval(days => $1)`,
      [STALE_AFTER_DAYS],
    );
    if (count > 0) {
      this.logger.error(
        `${count} workspace plan snapshot(s) are older than ${STALE_AFTER_DAYS} days`,
      );
    }
  }

  /**
   * Plans announcing a change within about a period whose allowance the credits
   * do not hold yet; `applySchedule` decides whether it is time.
   */
  private async applySchedules(): Promise<void> {
    const deadline = Date.now() + STEP_BUDGET_MS;
    let after = FIRST_UUID;
    let read: number;
    do {
      if (Date.now() >= deadline) return;
      const page = await this.dataSource.query<{ workspaceId: string }[]>(
        `SELECT p."workspaceId" FROM ee_workspace_plans p
           JOIN workspaces w ON w.id = p."workspaceId"
           JOIN ee_workspace_credits a ON a."workspaceId" = p."workspaceId"
          WHERE p."workspaceId" > $1
            AND (p."snapshot"->>'nextEffectiveAt')::timestamptz <= now() + interval '32 days'
            AND a."monthlyAllowance" IS DISTINCT FROM
                (p."snapshot"#>>'{next,limits,monthlyCredits}')::numeric
          ORDER BY p."workspaceId"
          LIMIT $2`,
        [after, PLAN_PAGE],
      );
      await this.each(page, ({ workspaceId }) => this.plans.applySchedule(workspaceId), deadline);
      read = page.length;
      after = page.at(-1)?.workspaceId ?? after;
    } while (read === PLAN_PAGE);
  }

  /**
   * Fetches the confirmed plans whose period ends soon, a page at a time within
   * the step's budget. It starts at a random one and wraps around, so that a run
   * which is out of time does not always leave the same ones.
   */
  private async refreshResetting(now: Date): Promise<void> {
    const deadline = Date.now() + STEP_BUDGET_MS;
    const start = randomUUID();
    for (const [from, to] of [
      [start, LAST_UUID],
      [FIRST_UUID, start],
    ]) {
      let after: string = from;
      let read: number;
      do {
        if (Date.now() >= deadline) return;
        const page = await this.dataSource.query<{ workspaceId: string; periodAnchor: Date }[]>(
          `SELECT p."workspaceId", p."periodAnchor" FROM ee_workspace_plans p
             JOIN workspaces w ON w.id = p."workspaceId"
            WHERE p.status = 'confirmed' AND p."workspaceId" > $1 AND p."workspaceId" <= $2
            ORDER BY p."workspaceId"
            LIMIT $3`,
          [after, to, PLAN_PAGE],
        );
        const resetting = page.filter(
          ({ periodAnchor }) =>
            periodAnchor <= now &&
            periodAt(periodAnchor, now).end.getTime() <= now.getTime() + RESET_AHEAD_MS,
        );
        await this.each(resetting, ({ workspaceId }) => this.plans.sync(workspaceId), deadline);
        read = page.length;
        after = page.at(-1)?.workspaceId ?? after;
      } while (read === PLAN_PAGE);
    }
  }

  private async fetchDefaultPlan(): Promise<void> {
    await this.systemConfigs.mergeSettingsSection(CONTROL_PLANE_SETTINGS_SECTION, {
      defaultPlan: await this.client.getDefaultPlan(),
    });
  }

  /** Meters the oldest workspaces that have no plan row yet; calls nothing. */
  private async enrol(): Promise<{ workspaceId: string }[]> {
    const missing = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT w.id AS "workspaceId" FROM workspaces w
        WHERE w."ownerId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ee_workspace_plans p WHERE p."workspaceId" = w.id)
        ORDER BY w."createdAt", w.id
        LIMIT $1`,
      [BATCH],
    );
    for (const { workspaceId } of missing) {
      await this.attempt(`workspace ${workspaceId}`, () =>
        this.dataSource.transaction((manager) =>
          this.plans.provision(manager, workspaceId, { existing: true }),
        ),
      );
    }
    return missing;
  }

  /**
   * Follows the changes since the stored cursor. A workspace that cannot be
   * applied now is marked `pending`, so the cursor always passes a whole page:
   * one failing workspace blocks nothing and is still retried.
   */
  private async applyChanges(): Promise<void> {
    const deadline = Date.now() + STEP_BUDGET_MS;
    const stored = (await this.systemConfigs.getSettings())[CONTROL_PLANE_SETTINGS_SECTION];
    let cursor = typeof stored?.cursor === 'string' ? stored.cursor : null;

    for (;;) {
      const { workspaceIds, nextCursor } = await this.client.listPlanChanges(cursor, CHANGES_PAGE);
      // Not of deleted workspaces: their rows are tombstones, or about to be
      const known = await this.dataSource.query<{ workspaceId: string }[]>(
        `SELECT p."workspaceId" FROM ee_workspace_plans p
           JOIN workspaces w ON w.id = p."workspaceId"
          WHERE p."workspaceId" = ANY($1::uuid[])`,
        [workspaceIds],
      );
      for (const { workspaceId } of known) {
        const applied =
          Date.now() < deadline &&
          (await this.attempt(`workspace ${workspaceId}`, () => this.plans.sync(workspaceId)));
        if (!applied) await this.plans.markPending(workspaceId);
      }

      if (nextCursor === null || nextCursor === cursor) return;
      await this.systemConfigs.mergeSettingsSection(CONTROL_PLANE_SETTINGS_SECTION, {
        cursor: nextCursor,
      });
      cursor = nextCursor;
      if (workspaceIds.length === 0 || Date.now() >= deadline) return;
    }
  }

  /**
   * The new enrolments first, oldest first, then the other pending rows: owners
   * in random order, so that rows which keep failing cannot starve the others,
   * each owner's oldest first.
   */
  private async retryPending(enrolled: { workspaceId: string }[]): Promise<void> {
    const others = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT p."workspaceId" FROM ee_workspace_plans p
         JOIN workspaces w ON w.id = p."workspaceId"
        WHERE p.status = 'pending' AND p."workspaceId" <> ALL($1::uuid[])
        ORDER BY md5(w."ownerId"::text || $3), w."createdAt", w.id
        LIMIT $2`,
      [enrolled.map((row) => row.workspaceId), BATCH, randomUUID()],
    );
    await this.each([...enrolled, ...others], ({ workspaceId }) =>
      this.plans.register(workspaceId),
    );
  }

  /** Only rows whose workspace is really gone: archived ones still exist. */
  private async reportDeletions(): Promise<void> {
    const gone = await this.plans.unreportedDeletions(null, BATCH);
    await this.each(gone, (deletion) => this.plans.reportDeletion(deletion));
  }

  /** A month after its report, a deleted workspace is forgotten. */
  private async purgeTombstones(): Promise<void> {
    await this.dataSource.query(
      `DELETE FROM ee_workspace_plans
        WHERE status = 'deleted' AND "syncedAt" < now() - interval '1 month'`,
    );
  }

  private async reportOwners(): Promise<void> {
    const changed = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT p."workspaceId" FROM ee_workspace_plans p
         JOIN workspaces w ON w.id = p."workspaceId"
        WHERE p."ownerUserId" <> w."ownerId"
        ORDER BY random()
        LIMIT $1`,
      [BATCH],
    );
    await this.each(changed, ({ workspaceId }) => this.plans.register(workspaceId));
  }

  /** One workspace at a time within the step's budget. */
  private async each<T extends { workspaceId: string }>(
    rows: T[],
    task: (row: T) => Promise<void>,
    deadline = Date.now() + STEP_BUDGET_MS,
  ): Promise<void> {
    for (const row of rows) {
      if (Date.now() >= deadline) return;
      await this.attempt(`workspace ${row.workspaceId}`, () => task(row));
    }
  }

  /** Logs a failure instead of passing it on. Messages carry no secret or owner. */
  private async attempt(subject: string, task: () => Promise<unknown>): Promise<boolean> {
    try {
      await task();
      return true;
    } catch (error) {
      const message = `${subject}: ${error instanceof Error ? error.message : 'unknown error'}`;
      if (error instanceof ControlPlaneUnavailableError) this.logger.warn(message);
      else this.logger.error(message);
      return false;
    }
  }
}
