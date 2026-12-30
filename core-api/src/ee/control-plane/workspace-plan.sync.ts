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
import { DataSource } from 'typeorm';
import { periodAt } from '../workspace-credits/domain/credit-period';
import { CONTROL_PLANE_MODE, CONTROL_PLANE_SETTINGS_SECTION } from './control-plane-mode';
import type { ControlPlaneMode } from './control-plane-mode';
import { ControlPlaneClient, ControlPlaneUnavailableError } from './control-plane.client';
import { WorkspacePlan } from './workspace-plan.entity';
import { databaseNow, WorkspacePlanService } from './workspace-plan.service';

/** Workspaces one step takes per run. */
const BATCH = 200;
const CHANGES_PAGE = 100;
/**
 * A step starts no new call after this long, so a run is at most about five
 * steps of this plus one call each: well within the lock below.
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
   * The default plan, changed plans, unconfirmed and unregistered workspaces,
   * deletions and new owners. Whatever fails is retried by a later run.
   */
  @Cron('*/5 * * * *')
  @Lock('cron:ee-workspace-plans-sync', { ttl: LOCK_TTL_MS })
  async syncPlans(): Promise<void> {
    if (!this.mode.enabled) return;
    const reachable = this.plans.canReachControlPlane();

    // First, so that the workspaces enrolled next get its credits
    if (reachable) await this.attempt('default plan', () => this.fetchDefaultPlan());
    const enrolled = await this.enrol();
    if (!reachable) return;
    await this.attempt('plan changes', () => this.applyChanges());
    await this.attempt('pending plans', () => this.retryPending(enrolled));
    await this.attempt('deletions', () => this.reportDeletions());
    await this.attempt('owners', () => this.reportOwners());
  }

  /**
   * Fetches the plans whose credits reset soon, in case their quota changed,
   * and those not fetched for days; logs the ones that stay stale.
   */
  @Cron('0 * * * *')
  @Lock('cron:ee-workspace-plans-reset', { ttl: LOCK_TTL_MS })
  async refreshBeforeReset(): Promise<void> {
    if (!this.mode.enabled) return;

    if (this.plans.canReachControlPlane()) {
      const now = await databaseNow(this.dataSource.manager);
      const confirmed = await this.dataSource.query<
        { workspaceId: string; periodAnchor: Date; syncedAt: Date | null }[]
      >(
        `SELECT p."workspaceId", p."periodAnchor", p."syncedAt" FROM ee_workspace_plans p
           JOIN workspaces w ON w.id = p."workspaceId"
          WHERE p.status = 'confirmed'
          ORDER BY p."syncedAt" NULLS FIRST`,
      );
      const resetting = confirmed.filter(
        ({ periodAnchor }) =>
          periodAnchor <= now &&
          periodAt(periodAnchor, now).end.getTime() <= now.getTime() + RESET_AHEAD_MS,
      );
      const aged = confirmed.filter(
        ({ syncedAt }) => !syncedAt || syncedAt.getTime() < now.getTime() - REFETCH_AFTER_MS,
      );
      for (const rows of [resetting, aged.slice(0, BATCH)]) {
        await this.each(rows, (workspaceId) => this.plans.sync(workspaceId));
      }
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

  private async fetchDefaultPlan(): Promise<void> {
    await this.systemConfigs.mergeSettingsSection(CONTROL_PLANE_SETTINGS_SECTION, {
      defaultPlan: await this.client.getDefaultPlan(),
    });
  }

  /** Meters the oldest workspaces that have no plan row yet; calls nothing. */
  private async enrol(): Promise<{ workspaceId: string }[]> {
    const missing = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT w.id AS "workspaceId" FROM workspaces w
        WHERE NOT EXISTS (SELECT 1 FROM ee_workspace_plans p WHERE p."workspaceId" = w.id)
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
      const known = await this.dataSource.query<{ workspaceId: string }[]>(
        `SELECT "workspaceId" FROM ee_workspace_plans WHERE "workspaceId" = ANY($1::uuid[])`,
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

  /** The new enrolments first, oldest first, so the oldest is registered first. */
  private async retryPending(enrolled: { workspaceId: string }[]): Promise<void> {
    // Random, so that rows which keep failing cannot starve the others
    const others = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT p."workspaceId" FROM ee_workspace_plans p
         JOIN workspaces w ON w.id = p."workspaceId"
        WHERE p.status = 'pending' AND p."workspaceId" <> ALL($1::uuid[])
        ORDER BY random()
        LIMIT $2`,
      [enrolled.map((row) => row.workspaceId), BATCH],
    );
    await this.each([...enrolled, ...others], (workspaceId) => this.plans.register(workspaceId));
  }

  /** Only rows whose workspace is really gone: archived ones still exist. */
  private async reportDeletions(): Promise<void> {
    const gone = await this.dataSource.query<{ workspaceId: string }[]>(
      `SELECT p."workspaceId" FROM ee_workspace_plans p
        WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = p."workspaceId")
        ORDER BY random()
        LIMIT $1`,
      [BATCH],
    );
    await this.each(gone, async (workspaceId) => {
      await this.client.deleteWorkspace(workspaceId);
      await this.dataSource.getRepository(WorkspacePlan).delete({ workspaceId });
    });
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
    await this.each(changed, (workspaceId) => this.plans.register(workspaceId));
  }

  /** One workspace at a time within the step's budget. */
  private async each(
    rows: { workspaceId: string }[],
    task: (workspaceId: string) => Promise<void>,
  ): Promise<void> {
    const deadline = Date.now() + STEP_BUDGET_MS;
    for (const { workspaceId } of rows) {
      if (Date.now() >= deadline) return;
      await this.attempt(`workspace ${workspaceId}`, () => task(workspaceId));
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
