/**
 * The safety nets. Each public method returns at once outside control plane
 * mode, before taking its Redis lock.
 */
import { Lock } from '@/services/redis/lock.decorator';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, QueryFailedError } from 'typeorm';
import { CONTROL_PLANE_MODE } from '../control-plane/control-plane-mode';
import type { ControlPlaneMode } from '../control-plane/control-plane-mode';
import { CreditLedgerService } from './credit-ledger.service';
import {
  CREDIT_CRON_BATCH,
  MAX_LIVE_PLAN_GRANTS,
  RECONCILE_REPORT_LIMIT,
  REPUBLISH_AFTER_SECONDS,
  STALE_PENDING_MINUTES,
} from './workspace-credits.constants';
import { WorkspaceCreditsQueue } from './workspace-credits.queue';

/** Ids only, at most `RECONCILE_REPORT_LIMIT` of each. */
export interface CreditReconciliationReport {
  /** Grants whose `remaining` is not the sum of their allocations (B1). */
  unbalancedGrants: string[];
  /** Transactions that do not match their allocations (B2). */
  unbalancedTransactions: string[];
  /** Requests pending for too long. */
  stalePending: string[];
  /** Workspaces with too many plan grants live at once. */
  crowdedWorkspaces: string[];
}

const NO_WORKSPACE = '00000000-0000-0000-0000-000000000000';
const LOCK_NOT_AVAILABLE = '55P03';
const LOCK_TTL_MS = 30 * 60 * 1000;
// Only queues jobs: a crashed holder must not stop the safety net for long
const REPUBLISH_LOCK_TTL_MS = 5 * 60 * 1000;

const isLockHeld = (error: unknown) =>
  error instanceof QueryFailedError &&
  (error.driverError as { code?: string }).code === LOCK_NOT_AVAILABLE;

@Injectable()
export class WorkspaceCreditsCrons {
  private readonly logger = new Logger(WorkspaceCreditsCrons.name);

  constructor(
    @Inject(CONTROL_PLANE_MODE) private readonly mode: ControlPlaneMode,
    private readonly dataSource: DataSource,
    private readonly ledger: CreditLedgerService,
    private readonly queue: WorkspaceCreditsQueue,
  ) {}

  /** Recovers requests whose job was never queued, or was lost by Redis. */
  @Cron('* * * * *')
  async republishPending(): Promise<void> {
    if (this.mode.enabled) await this.republishLocked();
  }

  /** Books expiries and new periods of workspaces nothing else touches. */
  @Cron('0 * * * *')
  async sweep(): Promise<void> {
    if (this.mode.enabled) await this.sweepLocked();
  }

  /** Reports what is wrong; repairs nothing. */
  @Cron('23 3 * * *')
  async reconcile(): Promise<CreditReconciliationReport | undefined> {
    return this.mode.enabled ? this.reconcileLocked() : undefined;
  }

  @Lock('cron:workspace-credits-republish', { ttl: REPUBLISH_LOCK_TTL_MS })
  private async republishLocked(): Promise<void> {
    await this.forEachWorkspace(
      `SELECT DISTINCT "workspaceId" FROM ee_workspace_credit_transactions
        WHERE status = 'pending'
          AND "createdAt" < now() - make_interval(secs => ${REPUBLISH_AFTER_SECONDS})
          AND "workspaceId" > $1
        ORDER BY "workspaceId" LIMIT $2`,
      (workspaceId) => {
        this.queue.publish(workspaceId);
        return Promise.resolve();
      },
    );
  }

  @Lock('cron:workspace-credits-sweep', { ttl: LOCK_TTL_MS })
  private async sweepLocked(): Promise<void> {
    await this.forEachWorkspace(
      `SELECT a."workspaceId" FROM ee_workspace_credits a
        WHERE a."workspaceId" > $1
          AND (a."periodEnd" <= now()
               OR EXISTS (SELECT 1 FROM ee_workspace_credit_grants g
                           WHERE g."workspaceId" = a."workspaceId"
                             AND g.remaining > 0 AND g."expiresAt" <= now()))
        ORDER BY a."workspaceId" LIMIT $2`,
      (workspaceId) => this.settle(workspaceId),
    );
  }

  /** A workspace that is busy settles itself; a broken one is left for later. */
  private async settle(workspaceId: string): Promise<void> {
    try {
      await this.dataSource.transaction(async (manager) => {
        const locked = await this.ledger.lock(manager, workspaceId, { nowait: true });
        if (locked) await this.ledger.settle(manager, locked);
      });
    } catch (error) {
      if (isLockHeld(error)) {
        this.logger.debug(`Credit sweep skipped busy workspace ${workspaceId}`);
        return;
      }
      this.logger.error(
        `Credit sweep failed for workspace ${workspaceId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** `sql` pages workspace ids: `$1` is the last one seen, `$2` the page size. */
  private async forEachWorkspace(
    sql: string,
    handle: (workspaceId: string) => Promise<void>,
  ): Promise<void> {
    let after = NO_WORKSPACE;
    for (;;) {
      const rows = await this.dataSource.query<{ workspaceId: string }[]>(sql, [
        after,
        CREDIT_CRON_BATCH,
      ]);
      for (const { workspaceId } of rows) {
        await handle(workspaceId);
        after = workspaceId;
      }
      if (rows.length < CREDIT_CRON_BATCH) return;
    }
  }

  @Lock('cron:workspace-credits-reconcile', { ttl: LOCK_TTL_MS })
  private async reconcileLocked(): Promise<CreditReconciliationReport | undefined> {
    const report: CreditReconciliationReport = {
      unbalancedGrants: await this.ids(
        `SELECT g.id FROM ee_workspace_credit_grants g
           LEFT JOIN ee_workspace_credit_allocations a ON a."grantId" = g.id
          GROUP BY g.id
         HAVING g.remaining <> COALESCE(SUM(a.amount), 0)
          LIMIT $1`,
      ),
      unbalancedTransactions: await this.ids(
        `SELECT t.id FROM ee_workspace_credit_transactions t
           LEFT JOIN ee_workspace_credit_allocations a ON a."transactionId" = t.id
          GROUP BY t.id
         HAVING (t.status = 'posted' AND t.amount <> COALESCE(SUM(a.amount), 0))
             OR (t.status <> 'posted' AND COUNT(a."transactionId") > 0)
          LIMIT $1`,
      ),
      stalePending: await this.ids(
        `SELECT id FROM ee_workspace_credit_transactions
          WHERE status = 'pending'
            AND "createdAt" < now() - make_interval(mins => ${STALE_PENDING_MINUTES})
          ORDER BY seq LIMIT $1`,
      ),
      crowdedWorkspaces: await this.ids(
        `SELECT "workspaceId" AS id FROM ee_workspace_credit_grants
          WHERE category = 'plan' AND "revokedAt" IS NULL AND "expiresAt" > now()
          GROUP BY "workspaceId"
         HAVING COUNT(*) > ${MAX_LIVE_PLAN_GRANTS}
          LIMIT $1`,
      ),
    };

    this.logFindings(report.unbalancedGrants, 'grant(s) do not match their allocations');
    this.logFindings(
      report.unbalancedTransactions,
      'transaction(s) do not match their allocations',
    );
    this.logFindings(
      report.stalePending,
      `request(s) pending for over ${STALE_PENDING_MINUTES} minutes`,
    );
    this.logFindings(
      report.crowdedWorkspaces,
      `workspace(s) with over ${MAX_LIVE_PLAN_GRANTS} live plan grants`,
    );
    return report;
  }

  private async ids(sql: string): Promise<string[]> {
    const rows = await this.dataSource.query<{ id: string }[]>(sql, [RECONCILE_REPORT_LIMIT]);
    return rows.map((row) => row.id);
  }

  private logFindings(ids: string[], finding: string): void {
    if (ids.length === 0) return;
    this.logger.error(`Credit reconciliation: ${ids.length} ${finding}: ${ids.join(', ')}`);
  }
}
