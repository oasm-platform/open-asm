import {
  BullMQName,
  JobStatus,
  ToolCategory,
  WorkerType,
} from '@/common/enums/enum';
import { JOB_RESULT_CONCURRENCY } from '@/common/constants/app.constants';
import { JobDataResultType } from '@/common/types/app.types';
import type { Asset } from '@/modules/assets/entities/assets.entity';
import type { HttpResponse } from '@/modules/assets/entities/http-response.entity';
import { DataAdapterService } from '@/modules/data-adapter/data-adapter.service';
import { StorageService } from '@/modules/storage/storage.service';
import { builtInTools } from '@/modules/tools/tools-provider/built-in-tools';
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

/** Shape of result JSON stored on S3 by the new category-specific endpoint. */
interface CategoryResultData {
  jobId?: string;
  error?: boolean;
  raw?: string | null;
  payload?: unknown;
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

/**
 * Built-in CLIs report "this target has nothing to scan" as an error — naabu
 * exits non-zero with a fatal line when the host does not resolve. That is the
 * target's condition, not a tool defect: failing the job burned its retries and
 * failed the whole step, which then skipped every step that needed it.
 *
 * Matched on the captured output, so a genuine tool error still fails.
 *
 * The same output is printed when the worker's resolver is unreachable, so an
 * asset that discovery already resolved (A/AAAA in `dnsRecords`) is never
 * benign: see {@link unresolvableButDiscoveredReason}.
 */
const BENIGN_BUILT_IN_OUTCOMES: {
  tool: RegExp;
  pattern: RegExp;
  reason: string;
}[] = [
  {
    tool: /^naabu$/i,
    pattern: /no valid ipv[46] or ipv[46] targets were found/i,
    reason: 'the host does not resolve to any address',
  },
];

/** @returns why the output is a benign "nothing to scan", if it is. */
function benignBuiltInReason(
  toolName: string,
  output?: string | null,
): string | undefined {
  if (!output) return undefined;
  return BENIGN_BUILT_IN_OUTCOMES.find(
    (entry) => entry.tool.test(toolName) && entry.pattern.test(output),
  )?.reason;
}

/** Address records discovery stored for the asset (dnsx `A` / `AAAA`). */
function discoveredAddresses(dnsRecords?: object | null): string[] {
  if (!dnsRecords) return [];
  const records = dnsRecords as Record<string, unknown>;
  return ['A', 'AAAA'].flatMap((type) => {
    const values = records[type];
    return Array.isArray(values)
      ? values.filter((v): v is string => typeof v === 'string' && v !== '')
      : [];
  });
}

/**
 * A "host does not resolve" outcome for a host discovery DID resolve is a DNS
 * failure on the worker, not the target's condition.
 * @returns the failure message, or undefined when the outcome stays benign.
 */
function unresolvableButDiscoveredReason(job: Job): string | undefined {
  const addresses = discoveredAddresses(job.asset?.dnsRecords);
  if (addresses.length === 0) return undefined;
  return (
    `${job.asset.value} resolved during discovery (${addresses.slice(0, 3).join(', ')}) ` +
    `but ${job.tool.name} could not resolve it: check the worker's DNS ` +
    `(outbound UDP/53 or WORKER_DNS_RESOLVERS)`
  );
}

/** True for the empty typed payload a structured connector result is sent with. */
function isEmptyPayload(payload: unknown): boolean {
  if (payload === null || payload === undefined) return true;
  if (Array.isArray(payload)) return payload.length === 0;
  return typeof payload === 'object' && Object.keys(payload).length === 0;
}

/**
 * The subdomains and http_probe connectors report their items once per job as a
 * JSON array in `raw`, with an empty typed payload. Turns that array into what
 * the data adapter takes for the category: subdomains → the array, http_probe →
 * its first item (one probe per job; extras are dropped with a warning).
 * @returns undefined for an empty array, i.e. an empty result.
 * @throws when `raw` is not a JSON array.
 */
function parseStructuredConnectorRaw(
  category: ToolCategory,
  raw: string,
  logger: Logger,
  jobId: string,
): JobDataResultType {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Connector result for job ${jobId} is not a JSON array`);
  }
  if (parsed.length === 0) return undefined;
  if (category === ToolCategory.SUBDOMAINS) return parsed as Asset[];
  if (parsed.length > 1) {
    logger.warn(
      `http_probe job ${jobId} returned ${parsed.length} items; using the first`,
    );
  }
  return parsed[0] as HttpResponse;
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
    }>,
  ): Promise<void> {
    const { workerId, jobId, resultRef, category } = bullJob.data;

    // resultRef is in format "bucket/filename"
    const [bucket, ...rest] = resultRef.split('/');
    const fileName = rest.join('/');

    const job = await this.jobsRegistryService.findJobForUpdate(
      workerId,
      jobId,
    );
    if (!job) {
      // The job is no longer ours: deleted, or (the common case) cancelled or
      // re-run while the worker was still executing it — the lookup only
      // matches IN_PROGRESS. Nothing can be processed — delete the staged
      // result file so it does not accumulate in storage as an orphan.
      this.logger.warn(
        `Job ${jobId} is no longer in progress for worker ${workerId} (cancelled, re-run or deleted); discarding result`,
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
      //
      // A built-in tool's "nothing to scan here" outcome takes the opposite
      // path: it is the target's condition, so the job completes with an empty
      // result instead of failing (and retrying, and failing its step).
      // Built-in only: the naabu connector reports an unresolvable host as an
      // empty success itself, and its failures (a DNS outage) must stay failures
      // even when the container log tail repeats the naabu line.
      const benignReason =
        job.tool.type === WorkerType.BUILT_IN
          ? benignBuiltInReason(job.tool.name, rawResult?.raw)
          : undefined;
      const dnsFailure = benignReason
        ? unresolvableButDiscoveredReason(job)
        : undefined;
      if (dnsFailure) {
        throw new WithFailurePayload(dnsFailure, rawResult.payload);
      }
      if (rawResult?.error && !benignReason) {
        throw new WithFailurePayload(
          normalizeFailureReason(rawResult.raw) ?? 'Job reported error',
          rawResult.payload,
        );
      }
      if (benignReason) {
        this.logger.log(
          `Built-in tool ${job.tool.name} found nothing to scan for job ${job.id} (${benignReason}); completing with an empty result`,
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

        if (benignReason || !raw) {
          // No output is a result, not a failure: the built-in CLIs exit 0 and
          // print nothing when they find nothing (a host with no open port, a
          // name that does not resolve, or a target dropping the probes). Failing
          // here turned a normal "nothing found" into a failed step, which then
          // skipped every job that needed it.
          if (!benignReason) {
            this.logger.log(
              `Built-in tool ${job.tool.name} produced no output; treating job ${job.id} as an empty result`,
            );
          }
          dataForSync = undefined;
        } else {
          dataForSync = builtInStep.parser(raw);
        }
      } else {
        // External/custom tool — use the structured payload directly; it is
        // synced by job.category (the guard above rejected a mismatch).
        dataForSync = (payload ?? undefined) as JobDataResultType;

        const structured =
          job.category === ToolCategory.SUBDOMAINS ||
          job.category === ToolCategory.HTTP_PROBE;
        if (
          structured &&
          job.tool.type === WorkerType.CONNECTOR &&
          isEmptyPayload(payload)
        ) {
          // Empty result is `[]`, or no output at all (benign, like built-ins).
          dataForSync = raw
            ? parseStructuredConnectorRaw(
                job.category,
                raw,
                this.logger,
                job.id,
              )
            : undefined;
          if (!dataForSync) {
            this.logger.log(
              `Connector ${job.tool.name} returned no ${job.category} items for job ${job.id}; completing with an empty result`,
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
      // IN_PROGRESS → COMPLETED is ours to make — an unconditional save would
      // overwrite the CANCELLED status and let the workflow keep spawning.
      const completion = await this.jobRepo.update(
        { id: job.id, status: JobStatus.IN_PROGRESS },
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

      // A scan that really ran (its result was synced, even an empty one) is
      // announced; the vulnerabilities module closes the findings of the same
      // scope it no longer reports. A "nothing to scan" outcome proves
      // nothing, so it is not.
      if (synced && !benignReason) {
        try {
          await this.events.emitAsync(JOB_RESULT_SYNCED_EVENT, {
            job,
            syncStartedAt,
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
}
