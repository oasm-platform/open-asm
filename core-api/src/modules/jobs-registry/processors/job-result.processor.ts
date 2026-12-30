import { BullMQName, JobStatus, ToolCategory, WorkerType } from '@/common/enums/enum';
import { JOB_RESULT_CONCURRENCY } from '@/common/constants/app.constants';
import { JobDataResultType } from '@/common/types/app.types';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import { DataAdapterService } from '@/modules/data-adapter/data-adapter.service';
import { StorageService } from '@/modules/storage/storage.service';
import { SINGLE_DATA_FROM_FINDINGS_CATEGORIES } from '@/modules/tools/tool-categories';
import { builtInTools } from '@/modules/tools/tools-provider/built-in-tools';
import { WorkerInstance } from '@/modules/workers/entities/worker.entity';
import { RedisService } from '@/services/redis/redis.service';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Job as BullJob, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { DataPayloadResult } from '../dto/jobs-registry.dto';
import { Job } from '../entities/job.entity';
import { JOB_RESULT_SYNCED_EVENT, type JobResultSyncedEvent } from '../job.events';
import { JobsRegistryService } from '../jobs-registry.service';
import { WorkflowRunnerService } from '../workflow-runner.service';
import { CONNECTOR_RESULT_PARSERS } from './connector-results';

/** Shape of result JSON stored on S3 by the new category-specific endpoint. */
interface CategoryResultData {
  jobId?: string;
  error?: boolean;
  raw?: string | null;
  payload?: unknown;
  /** Why the run stopped early, on a result that covers only part of it. */
  partialReason?: string | null;
}

/**
 * The worker's failure report travels in `raw` when `error` is set. Returns it
 * trimmed, or undefined when it carries nothing usable (a built-in tool that
 * failed before producing output), so the caller can fall back to a generic
 * message instead of persisting an empty error.
 */
function normalizeFailureReason(
  raw: string | null | undefined,
): string | undefined {
  const reason = raw?.trim();
  if (!reason) {
    return undefined;
  }
  return reason;
}

/**
 * A job failure carrying the partial result the worker had already collected.
 *
 * The console's error dialog renders the error log's payload next to the
 * message, and the processor used to pass a hardcoded `{}` — the dialog showed
 * an empty "Payload" box that told an operator nothing. The staged result
 * document still holds whatever the connector produced before it failed (open
 * ports, findings), so it rides along on the error instead of being dropped.
 */
class WithFailurePayload extends Error {
  constructor(
    message: string,
    readonly payload: unknown,
  ) {
    super(message);
  }
}

/** True for the empty typed payload a structured connector result is sent with. */
function isEmptyPayload(payload: unknown): boolean {
  if (payload === null || payload === undefined) return true;
  if (Array.isArray(payload)) return payload.length === 0;
  return typeof payload === 'object' && Object.keys(payload).length === 0;
}

@Processor(BullMQName.JOB_RESULT, {
  concurrency: JOB_RESULT_CONCURRENCY,
})
export class JobResultProcessor extends WorkerHost {
  private readonly logger = new Logger(JobResultProcessor.name);

  constructor(
    private readonly jobsRegistryService: JobsRegistryService,
    private readonly workflowRunnerService: WorkflowRunnerService,
    private readonly dataAdapterService: DataAdapterService,
    private readonly redis: RedisService,
    private readonly storageService: StorageService,
    private readonly connectorRegistry: ConnectorRegistryService,
    @InjectRepository(Job)
    private readonly jobRepo: Repository<Job>,
    private readonly events: EventEmitter2,
  ) {
    super();
  }

  async process(
    bullJob: BullJob<{
      workerId: string;
      jobId: string;
      resultRef: string;
      category?: string;
      /** Run the report names; absent (or null) from an older worker. */
      runGeneration?: number | null;
    }>,
  ): Promise<void> {
    const { workerId, jobId, resultRef, category, runGeneration } =
      bullJob.data;

    // resultRef is in format "bucket/filename"
    const [bucket, ...rest] = resultRef.split('/');
    const fileName = rest.join('/');

    const job = await this.jobsRegistryService.findJobForUpdate(
      workerId,
      jobId,
    );
    // A re-run keeps the job id, and its worker may be the same one: only the
    // run number tells a late report of the old execution from the new one.
    const stale =
      !!job &&
      runGeneration !== undefined &&
      runGeneration !== null &&
      runGeneration !== job.retryCount;

    if (!job || stale) {
      // The job is no longer ours: deleted, or (the common case) cancelled or
      // re-run while the worker was still executing it — the lookup only
      // matches IN_PROGRESS. Nothing can be processed — delete the staged
      // result file so it does not accumulate in storage as an orphan.
      this.logger.warn(
        stale
          ? `Result of run ${runGeneration} of job ${jobId} arrived during run ${job.retryCount}; discarding result`
          : `Job ${jobId} is no longer in progress for worker ${workerId} (cancelled, re-run or deleted); discarding result`,
      );
      try {
        await this.storageService.deleteFile(fileName, bucket);
      } catch (error) {
        this.logger.error(
          `Failed to delete orphaned result file ${resultRef}:`,
          error,
        );
      }
      return;
    }

    try {
      // A result is shaped by the endpoint it was posted to; syncing it through
      // a different category's handler would write the wrong data. Retrying
      // cannot fix it, so the job fails on this attempt.
      if (category && category !== (job.category as string)) {
        throw new UnrecoverableError(
          `Result posted as "${category}" but job ${job.id} runs "${job.category}"`,
        );
      }

      // Read result JSON. The new split-result endpoint stores the full DTO
      // (e.g. SubdomainResultDto → {jobId, error, raw, payload}) while the
      // deprecated endpoint stores only DataPayloadResult ({error, raw, payload}).
      // Both have error/raw/payload at root — parse them in a format-agnostic way.
      const rawResult =
        await this.storageService.readJsonFile<CategoryResultData>(
          fileName,
          bucket,
        );

      // Check error flag BEFORE syncing data — avoid wasting work on failed jobs.
      // The worker writes its failure report into `raw` (executor error, adapter
      // error and the tail of the container log). Surfacing that instead of a
      // fixed string is the whole difference between an actionable failure and
      // "Job reported error" — the message lands on the job row AND in the
      // error-log entry the console renders.
      if (rawResult?.error) {
        throw new WithFailurePayload(
          normalizeFailureReason(rawResult.raw) ?? 'Job reported error',
          rawResult.payload,
        );
      }

      const raw = rawResult.raw ?? undefined;
      const payload = rawResult.payload;
      const isBuiltInTools = job.tool.type === WorkerType.BUILT_IN;

      let dataForSync: JobDataResultType;

      if (isBuiltInTools) {
        const builtInStep = builtInTools.find(
          (tool) => tool.name === job.tool.name,
        );

        if (!builtInStep) {
          throw new Error(`Built-in step not found for tool: ${job.tool.name}`);
        }

        if (!builtInStep.parser) {
          throw new Error(
            `Parser function not found for built-in tool: ${job.tool.name}`,
          );
        }

        if (!raw) {
          // No output is a result, not a failure: a built-in CLI that finds
          // nothing prints nothing, and failing here would skip every step
          // that needs it.
          this.logger.log(
            `Built-in tool ${job.tool.name} produced no output; treating job ${job.id} as an empty result`,
          );
          dataForSync = undefined;
        } else {
          dataForSync = builtInStep.parser(raw);
        }
      } else {
        // External/custom tool — use the structured payload directly; it is
        // synced by job.category (the guard above rejected a mismatch).
        dataForSync = (payload ?? undefined) as JobDataResultType;

        const rawParser =
          job.tool.type === WorkerType.CONNECTOR
            ? CONNECTOR_RESULT_PARSERS[job.category]
            : undefined;
        if (rawParser && isEmptyPayload(payload)) {
          // A preinstalled connector of a `requiresRaw` category always sends
          // at least `[]`. An older node-mode worker ignores the structured
          // field and sends none, or the CLI's plain output: a lost result,
          // not an empty one.
          const preinstalled =
            this.connectorRegistry.getConnector(job.tool.name)?.preinstalled ===
            true;
          if (!raw && preinstalled && rawParser.requiresRaw) {
            throw new UnrecoverableError(
              `${job.tool.name} result arrived without structured data; upgrade the worker`,
            );
          }
          if (
            !raw &&
            SINGLE_DATA_FROM_FINDINGS_CATEGORIES.includes(job.category) &&
            !(await this.readsFindingData(workerId))
          ) {
            // Dispatch holds these jobs for capable workers; this catches one
            // claimed from the cached row of a worker just downgraded.
            throw new UnrecoverableError(
              'screenshot result arrived without image data; upgrade the worker',
            );
          }
          // Empty result is the parser's own empty value, or no output at all.
          try {
            dataForSync = raw
              ? rawParser.parse(raw, { jobId: job.id, logger: this.logger })
              : undefined;
          } catch (error) {
            const reason =
              error instanceof Error ? error.message : String(error);
            if (preinstalled) {
              // Only a `requiresRaw` category had plain output from an
              // older worker; a screenshot parse failure is the connector's.
              const hint = rawParser.requiresRaw
                ? '; an older worker sends plain output, upgrade the worker'
                : '';
              throw new UnrecoverableError(
                `${job.tool.name} sent an unparseable ${job.category} result: ${reason}${hint}`,
              );
            }
            // A third-party connector may put a log line in `raw`; that is
            // no result, not a failed job (same as an external tool without
            // a payload).
            this.logger.warn(
              `Connector ${job.tool.name} sent unparseable ${job.category} output for job ${job.id} (${reason}). Skipping data sync.`,
            );
            dataForSync = undefined;
          }
          if (!dataForSync) {
            const nothing =
              job.category === ToolCategory.SCREENSHOT
                ? 'no screenshot'
                : `no ${job.category} items`;
            this.logger.log(
              `Connector ${job.tool.name} returned ${nothing} for job ${job.id}; completing with an empty result`,
            );
          }
        } else if (!dataForSync) {
          this.logger.warn(
            `No structured payload for external tool ${job.tool.name} ` +
              `(category: ${category ?? job.category}). Skipping data sync.`,
          );
        }
      }

      // Taken before the sync: a finding this job reports gets a lastSeenDate
      // at or after it, so the auto-close can tell what it did not report.
      const syncStartedAt = new Date();
      const synced = Boolean(job.isSaveData) && dataForSync !== undefined;
      if (synced) {
        await this.dataAdapterService.syncData({
          data: dataForSync,
          job,
        });
      }

      const completedAt = new Date();
      // Conditional write: the run may have been cancelled (or the job
      // re-run) while this result was being processed. Only the transition
      // IN_PROGRESS → COMPLETED of the run read above is ours to make — an
      // unconditional save would overwrite the CANCELLED status and let the
      // workflow keep spawning.
      const completion = await this.jobRepo.update(
        { id: job.id, status: JobStatus.IN_PROGRESS, retryCount: job.retryCount },
        { status: JobStatus.COMPLETED, completedAt },
      );

      if (!completion.affected) {
        this.logger.warn(
          `Job ${job.id} left IN_PROGRESS before its result was applied; discarding result`,
        );
        try {
          await this.storageService.deleteFile(fileName, bucket);
        } catch (error) {
          this.logger.error(
            `Failed to delete discarded result file ${resultRef}:`,
            error,
          );
        }
        return;
      }

      const completedJob = { ...job, status: JobStatus.COMPLETED, completedAt };

      const partialReason = normalizeFailureReason(rawResult.partialReason);
      if (partialReason) {
        await this.jobsRegistryService.recordPartialResult(job, partialReason);
      }

      // A scan that really ran (its result was synced, even an empty one) is
      // announced; the vulnerabilities module closes the findings of the same
      // scope it no longer reports.
      if (synced) {
        try {
          await this.events.emitAsync(JOB_RESULT_SYNCED_EVENT, {
            job,
            syncStartedAt,
            partial: partialReason !== undefined,
          } satisfies JobResultSyncedEvent);
        } catch (error) {
          this.logger.error(
            `Listeners of ${JOB_RESULT_SYNCED_EVENT} failed for job ${job.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      // Hand the terminal job to the workflow engine: it dispatches every step
      // whose `needs` are now satisfied and marks the run done when nothing is
      // left to run. A step that spawns no jobs is a no-input skip, not the end
      // of the run — the engine decides.
      await this.workflowRunnerService.onJobTerminal(completedJob);

      if (job.isPublishEvent) {
        await this.redis.publish(
          `jobs:${job.id}`,
          JSON.stringify(completedJob),
        );
      }

      // Success case: delete the result file
      try {
        await this.storageService.deleteFile(fileName, bucket);
      } catch (error) {
        this.logger.error(
          `Failed to delete result file on success ${resultRef}:`,
          error,
        );
      }
    } catch (e) {
      const isLastAttempt =
        e instanceof UnrecoverableError ||
        bullJob.attemptsMade + 1 >= (bullJob.opts.attempts || 1);

      if (isLastAttempt) {
        // `data` is a DataPayloadResult whose `payload` is the only field read
        // back (handleJobError stores it verbatim in the error log); here it is
        // just the array the connector had collected, hence the cast.
        const partial = e instanceof WithFailurePayload ? e.payload : undefined;

        await this.jobsRegistryService.handleJobError(
          { jobId, data: { payload: partial } as DataPayloadResult },
          job,
          e instanceof Error ? e : new Error(String(e)),
        );

        // A permanently failed job is a terminal outcome for its step: let the
        // engine skip the dependents and finish the run (previously a failed
        // step left the run "incomplete" forever).
        await this.workflowRunnerService.onJobTerminal(job);

        // Final failure: delete the result file
        try {
          await this.storageService.deleteFile(fileName, bucket);
        } catch (error) {
          this.logger.error(
            `Failed to delete result file on final failure ${resultRef}:`,
            error,
          );
        }
      }

      // Throw error to let BullMQ handle retry logic
      throw e;
    }
  }

  /** The worker advertised single_data_from_findings on its last Join. */
  private async readsFindingData(workerId: string): Promise<boolean> {
    const worker = await this.jobRepo.manager.findOne(WorkerInstance, {
      where: { id: workerId },
      select: { id: true, singleDataFromFindings: true },
    });
    return worker?.singleDataFromFindings === true;
  }
}
