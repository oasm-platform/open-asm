import {
  JOB_PENDING_EXPIRY_BATCH,
  JOB_PENDING_EXPIRY_MINUTES,
  JOB_PENDING_EXPIRY_REASON,
} from '@/common/constants/app.constants';
import { Lock } from '@/services/redis/lock.decorator';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { JobErrorLog } from './entities/job-error-log.entity';
import { WorkflowRunnerService } from './workflow-runner.service';

/**
 * Gives up on pending jobs that no worker claims (#936).
 *
 * A job only leaves PENDING when a matching worker claims it. With no such
 * worker (none in the workspace, wrong run mode, nobody on the target's
 * internal network) it stayed pending forever, and its run never finished.
 *
 * A pending job older than {@link JOB_PENDING_EXPIRY_MINUTES} is cancelled when
 * its run is idle: no job of the run is in progress or reached a terminal
 * state within the same window. The reason goes to `job_error_log`. CANCELLED,
 * not FAILED: `WorkersService.resetStuckAndFailedJobs` requeues FAILED jobs.
 * Not SKIPPED either: the engine counts a step of skipped jobs as done.
 *
 * Each affected run is then advanced, so the engine closes it (a cancelled
 * step blocks its dependants) and emits `WORKFLOW_END`.
 *
 * Runs every 10 minutes behind a Redis lock, so one replica sweeps.
 */
@Injectable()
export class JobPendingExpiryService {
  private readonly logger = new Logger(JobPendingExpiryService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly workflowRunnerService: WorkflowRunnerService,
  ) {}

  @Cron('*/10 * * * *')
  @Lock('cron:jobs-pending-expiry', { ttl: 10 * 60 * 1000 })
  async expirePendingJobs(): Promise<void> {
    let expired = 0;

    for (;;) {
      const rows = await this.expireBatch();
      expired += rows.length;
      await this.advanceRuns(rows);
      if (rows.length < JOB_PENDING_EXPIRY_BATCH) break;
    }

    if (expired > 0) {
      this.logger.log(
        `Pending expiry: cancelled ${expired} job(s) no worker claimed within ${JOB_PENDING_EXPIRY_MINUTES} minute(s)`,
      );
    }
  }

  /** Cancels one batch and logs the reason on each job, in one transaction. */
  private expireBatch(): Promise<
    { id: string; jobHistoryId: string | null }[]
  > {
    return this.dataSource.transaction(async (manager) => {
      // TypeORM answers an UPDATE with `[rows, rowCount]`, not the rows.
      const [rows]: [{ id: string; jobHistoryId: string | null }[], number] =
        await manager.query(
          `WITH expired AS (
             SELECT j.id
               FROM jobs j
              WHERE j.status = 'pending'
                AND j."createdAt" < now() - make_interval(mins => $1)
                AND NOT EXISTS (
                  -- The run's jobs, and always the job itself: a job with no
                  -- run (older rows) is judged on its own activity.
                  SELECT 1 FROM jobs a
                   WHERE (a."jobHistoryId" = j."jobHistoryId" OR a.id = j.id)
                     AND (a.status = 'in_progress'
                          OR COALESCE(a."completedAt", a."updatedAt") > now() - make_interval(mins => $1))
                )
              LIMIT $2
              FOR UPDATE OF j SKIP LOCKED
           )
           UPDATE jobs
              SET status = 'cancelled', "completedAt" = now(), "updatedAt" = now()
             FROM expired
            WHERE jobs.id = expired.id
              AND jobs.status = 'pending'
           RETURNING jobs.id, jobs."jobHistoryId"`,
          [JOB_PENDING_EXPIRY_MINUTES, JOB_PENDING_EXPIRY_BATCH],
        );

      if (rows.length > 0) {
        await manager.insert(
          JobErrorLog,
          rows.map((row) => ({
            jobId: row.id,
            logMessage: JOB_PENDING_EXPIRY_REASON,
            payload: '{}',
          })),
        );
      }
      return rows;
    });
  }

  /** Lets the engine close every run the batch touched. One failure never stops the rest. */
  private async advanceRuns(
    rows: { jobHistoryId: string | null }[],
  ): Promise<void> {
    const runIds = new Set(
      rows.flatMap((row) => (row.jobHistoryId ? [row.jobHistoryId] : [])),
    );
    for (const runId of runIds) {
      try {
        await this.workflowRunnerService.advanceRun(runId);
      } catch (error) {
        this.logger.warn(
          `Failed to advance run ${runId} after expiring its pending jobs: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
