import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { GetManyBaseResponseDto } from '@/common/dtos/get-many-base.dto';
import {
  JOB_INSERT_CHUNK,
  JOB_MAX_RETRIES,
  isRetriedFailedJob,
} from '@/common/constants/app.constants';
import { BullMQName, DefaultWorkflow, EventTriggerType, JobPriority, JobStatus, ToolCategory } from '@/common/enums/enum';
import bindingCommand from '@/common/utils/binding-command.util';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { DataSource, DeepPartial, EntityManager, In, Not, Repository, SelectQueryBuilder } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import { StorageService } from '../storage/storage.service';
import { ToolConfigProfilesService } from '../tools/tool-config-profiles.service';
import {
  getSensitiveFields,
  maskProfile,
} from '../tools/validators/tool-config-profiles.crypto';
import {
  resolveToolCategory,
  SINGLE_DATA_FROM_FINDINGS_CATEGORIES,
  STRUCTURED_CONNECTOR_CATEGORIES,
} from '../tools/tool-categories';
import { resolveStepInputs } from '../tools/tool-io';
import { resolveToolTargetTypes } from '../tools/tool-target-types';
import { builtInTools } from '../tools/tools-provider/built-in-tools';
import { ToolsService } from '../tools/tools.service';
import { planStepInputs } from './step-inputs';
import { StepScopeLoader } from './step-scope.loader';
import { withStepSkipped } from '../workflows/workflow-graph';
import { WorkerStreamRegistry } from '../workers/worker-stream-registry.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { GetManyJobsRequestDto } from './dto/get-many-jobs.dto';
import { JobListItemDto } from './dto/job-list-item.dto';
import { BaseResultDto, CreateJobs, UpdateResultDto } from './dto/jobs-registry.dto';
import { JobErrorLog } from './entities/job-error-log.entity';
import { JobHistory } from './entities/job-history.entity';
import { Job } from './entities/job.entity';
import { isNotFound } from '@/common/errors/error-checks';
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';

/**
 * Sortable columns for Job, whitelisted to prevent SQL injection via
 * ORDER BY interpolation (client-supplied column names are never trusted).
 */
const JOB_SORTABLE_COLUMNS: string[] = [
  'id',
  'createdAt',
  'updatedAt',
  'completedAt',
  'pickJobAt',
  'priority',
  'status',
  'category',
  'workerId',
  'retryCount',
];

const NO_CONNECTOR_WORKER_MESSAGE =
  'No node-mode worker is connected to this workspace. Connectors, including subfinder, httpx, naabu and screenshot, need a worker started with --mode node and access to Docker.';
const NO_STRUCTURED_CONNECTOR_WORKER_MESSAGE =
  'No connected node-mode worker in this workspace can run subdomains or http_probe connectors. Upgrade the worker.';
const NO_SINGLE_DATA_CONNECTOR_WORKER_MESSAGE =
  'No connected node-mode worker in this workspace can run screenshot connectors. Upgrade the worker.';

/** `cancelJob`'s answer for a job it left alone; the audit skips it. */
export const JOB_ALREADY_FINISHED_MESSAGE = 'Job already finished';

/** `cancelJobHistory`'s answer when it changed nothing; the audit skips it. */
export const RUN_ALREADY_FINISHED_MESSAGE = 'Run already finished';

/** The conflict `reRunJob` answers for a job it left alone. */
export const JOB_STILL_ACTIVE_MESSAGE = 'Job is still queued or running';

/** Platform-set config keys: from TemplatesService.run and claim-time signing only. */
const TEMPLATE_CONFIG_KEYS = ['customTemplateIds', 'customTemplates'];

function withoutTemplateKeys(
  config: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!config || !TEMPLATE_CONFIG_KEYS.some((key) => key in config)) return config;
  const rest = { ...config };
  for (const key of TEMPLATE_CONFIG_KEYS) delete rest[key];
  return rest;
}

/**
 * Whether the workflow is one of the shipped templates. Their step config comes
 * from the YAML (the boot sync restores it), not from the user, so it only
 * fills in what the profile leaves out.
 */
function isDefaultWorkflow(workflow: CreateJobs['workflow']): boolean {
  return Object.values(DefaultWorkflow).includes(
    workflow?.filePath as DefaultWorkflow,
  );
}

@Injectable()
export class JobsRegistryService {
  /** Loads the assets, services and URLs a step's jobs are planned over. */
  private readonly stepScope: StepScopeLoader;

  constructor(
    @InjectRepository(Job) public readonly repo: Repository<Job>,
    @InjectRepository(JobHistory)
    public readonly jobHistoryRepo: Repository<JobHistory>,
    @InjectRepository(JobErrorLog)
    public readonly jobErrorLogRepo: Repository<JobErrorLog>,
    private dataSource: DataSource,
    private toolsService: ToolsService,
    private storageService: StorageService,
    @InjectQueue(BullMQName.JOB_RESULT) private jobResultQueue: Queue,
    private eventEmitter: EventEmitter2,
    private workspaceService: WorkspacesService,
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly toolConfigProfilesService: ToolConfigProfilesService,
    private readonly workerStreamRegistry: WorkerStreamRegistry,
  ) {
    this.stepScope = new StepScopeLoader(dataSource);
  }
  private readonly logger = new Logger(JobsRegistryService.name);
  public async getManyJobs(
    workspaceId: string,
    query: GetManyJobsRequestDto,
  ): Promise<GetManyBaseResponseDto<JobListItemDto>> {
    const { limit, page, sortOrder, jobHistoryId, jobStatus } = query;
    let { sortBy } = query;

    if (!JOB_SORTABLE_COLUMNS.includes(sortBy)) {
      sortBy = 'createdAt';
    }

    const qb = this.jobListQuery();
    if (jobHistoryId) {
      qb.andWhere('job.jobHistoryId = :jobHistoryId', { jobHistoryId });
    }

    // 'all' is a UI convention meaning "no status filter"
    if (jobStatus && jobStatus !== 'all') {
      qb.andWhere('job.status = :jobStatus', { jobStatus });
    }

    // Tenant scope always comes from the authenticated request context,
    // never from a client-supplied query parameter.
    qb.andWhere('target.workspaceId = :workspaceId', { workspaceId });

    qb.take(query.limit)
      .skip((page - 1) * limit)
      .orderBy(`job.${sortBy}`, sortOrder)
      .addOrderBy('job.id', 'ASC');

    const [data, total] = await qb.getManyAndCount();

    // `config` is persisted already-decrypted (see resolveConfigForJob), so it
    // must be masked before it leaves the API. The sensitive-name heuristic runs
    // over both the connector schema and the actual keys, so a connector without
    // a resolvable schema still masks instead of leaking plaintext.
    for (const job of data) {
      job.config = this.maskJobConfig(job);
    }

    return getManyResponse<JobListItemDto>({ query, data, total });
  }

  /**
   * The one job of a run, as the detail view of its row needs it: the job's
   * own columns, tool, asset, asset service and error logs, config masked.
   * Columns are listed one by one: selecting the entity whole would also send
   * the tool's raw output (`rawResult`, `pathResult`) and `inputs`, which
   * nothing renders. Unknown, or a job of another run or workspace: NotFound.
   */
  public async getRunJob(
    workspaceId: string,
    jobHistoryId: string,
    jobId: string,
  ): Promise<JobListItemDto> {
    const job = await this.repo
      .createQueryBuilder('job')
      .select([
        'job.id',
        'job.status',
        'job.category',
        'job.priority',
        'job.workerId',
        'job.retryCount',
        'job.command',
        'job.config',
        'job.createdAt',
        'job.updatedAt',
        'job.pickJobAt',
        'job.completedAt',
        'job.assetServiceId',
      ])
      .leftJoin('job.tool', 'tool')
      .addSelect(['tool.id', 'tool.name', 'tool.logoUrl'])
      .leftJoin('job.asset', 'asset')
      .addSelect(['asset.id', 'asset.value', 'asset.targetId'])
      .leftJoin('asset.target', 'target')
      .leftJoin('job.assetService', 'assetService')
      .addSelect(['assetService.id', 'assetService.value'])
      .leftJoin('job.errorLogs', 'errorLogs')
      .addSelect(['errorLogs.id', 'errorLogs.logMessage', 'errorLogs.payload'])
      .where('job.id = :jobId', { jobId })
      .andWhere('job.jobHistoryId = :jobHistoryId', { jobHistoryId })
      // Tenant scope comes from the authenticated request, never from a client value.
      .andWhere('target.workspaceId = :workspaceId', { workspaceId })
      .getOne();
    if (!job) throw new NotFoundError('Job not found in run');

    job.config = this.maskJobConfig(job);
    return job;
  }

  /** The hydration shared by every full-job read; callers add the scope. */
  private jobListQuery(): SelectQueryBuilder<Job> {
    return this.repo
      .createQueryBuilder('job')
      // Only hydrate the tool columns the UI renders (id/name/logoUrl) —
      // selecting the full Tool entity wastes bandwidth on every list row.
      .leftJoin('job.tool', 'tool')
      .addSelect(['tool.id', 'tool.name', 'tool.logoUrl'])
      // Only hydrate the asset columns the UI renders (id/value/targetId) —
      // selecting the full Asset entity (incl. dnsRecords, target) wastes
      // bandwidth on every list row. The target join stays: it backs the
      // tenant workspaceId filter below.
      .leftJoin('job.asset', 'asset')
      .addSelect(['asset.id', 'asset.value', 'asset.targetId'])
      .leftJoin('asset.target', 'target')
      .leftJoinAndSelect('job.assetService', 'assetService')
      .leftJoinAndSelect('job.errorLogs', 'errorLogs')
      .where('1=1');
  }

  /** Returns the job config with every secret replaced by a `****…` mask. */
  private maskJobConfig(job: Job): Record<string, unknown> | null {
    const config = job.config;
    if (!config || typeof config !== 'object') return config ?? null;

    const entry = job.tool
      ? this.connectorRegistry.getConnector(job.tool.name)
      : null;
    const schemaFields = getSensitiveFields(entry?.configSchema);
    // Synthesize a schema from the real keys: isSensitiveField() only needs the
    // property name plus a truthy object value to apply the name heuristic.
    const nameFields = getSensitiveFields({
      properties: Object.fromEntries(
        Object.keys(config).map((key) => [key, {}]),
      ),
    });

    return maskProfile(config, [...new Set([...schemaFields, ...nameFields])]);
  }

  /**
   * Creates jobs for given tools and targets, linked to a jobHistory.
   * @param tools list of tools to run
   * @param targets list of targets to scan
   * @param workflow optional workflow to link
   */
  public async createNewJob({
    tool,
    targetIds,
    workspaceId,
    assetIds,
    assetServiceIds,
    workflow,
    jobHistory: existingJobHistory,
    priority,
    isSaveRawResult,
    jobName,
    isPublishEvent,
    jobRunType,
    configProfileId,
    config: inlineConfig,
    defaults: stepDefaults,
    category,
    customTemplateIds,
    input,
  }: CreateJobs,
  {
    manager,
  }: {
    /**
     * Writes the jobs on this transaction instead of committing them on their
     * own; the caller then owns `notifyJobsAvailable` after its commit.
     */
    manager?: EntityManager;
  } = {}): Promise<Job[]> {
    // Every job is created here (workflow steps, host and template scans), so a
    // banned workspace cannot get one whichever route asks.
    await this.workspaceService.assertNotBanned(workspaceId);

    // A workflow's inline config is author-controlled and never schema-checked:
    // template keys there would run templates the author cannot read, or seed
    // a shared connector cache. Only the explicit customTemplateIds may set them.
    const config = withoutTemplateKeys(inlineConfig);
    if (!tool) {
      throw new Error('Tool is required for creating a job');
    }

    // Throws for a category the tool does not declare — the step fails with that message.
    const categorySpec = resolveToolCategory(tool, category);
    const jobCategory = categorySpec.name;

    // Detect connector jobs: Tool.name IS the connector slug
    const connectorEntry = this.connectorRegistry.getConnector(tool.name);
    const isConnector = !!connectorEntry?.image;

    // Resolve merged final config for connector jobs.
    // Catches both assertProfileOwnership (orphan profile) and
    // resolveConfigForJob errors, persisting FAILED job + error log
    // so the job-log UI surfaces the failure, then rethrows.
    let mergedConfig: Record<string, unknown> | undefined;
    if (isConnector) {
      try {
        // Validate configProfileId belongs to same workspace AND tool
        if (configProfileId) {
          await this.toolConfigProfilesService.assertProfileOwnership(
            workspaceId,
            configProfileId,
            tool.id!,
          );
        }

        mergedConfig = await this.toolConfigProfilesService.resolveConfigForJob(
          workspaceId,
          tool.id!,
          isDefaultWorkflow(workflow)
            ? { defaults: config, configProfileId }
            : {
                config,
                defaults: withoutTemplateKeys(stepDefaults),
                configProfileId,
              },
        );

        // Nothing resolved: only a connector with required config fields fails.
        // The others run on their own defaults with no config.
        if (
          !mergedConfig &&
          (!config || Object.keys(config).length === 0) &&
          this.connectorRegistry.requiresConfig(tool.name)
        ) {
          throw new InvalidInputError(
            `missing/default profile for connector "${tool.name}": tool requires configuration but no profile was provided or found`,
          );
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `[config-profile] ${tool.name}: ${message} (profileId=${configProfileId ?? 'none'}, workspace=${workspaceId})`,
        );
        await this.persistFailedConfigJob({
          tool,
          category: jobCategory,
          workflow,
          jobHistory: existingJobHistory,
          jobRunType,
          jobName,
          configProfileId,
          config,
          workspaceId,
          message,
        });
        throw error;
      }

      if (customTemplateIds?.length) {
        mergedConfig = { ...mergedConfig, customTemplateIds };
      }
    }

    if (
      priority &&
      (priority < JobPriority.CRITICAL || priority > JobPriority.BACKGROUND)
    ) {
      priority = tool.priority || JobPriority.BACKGROUND;
    } else if (!priority) {
      priority = tool.priority || JobPriority.BACKGROUND;
    }
    // Step 1: create job history
    let jobHistory: JobHistory;

    if (existingJobHistory) {
      jobHistory = existingJobHistory;
    } else {
      jobHistory = this.jobHistoryRepo.create({
        workflow,
        jobRunType,
        jobHistoryName: jobName,
      });
      await this.jobHistoryRepo.save(jobHistory);
      this.eventEmitter.emit(EventTriggerType.WORKFLOW_START, {
        tool,
        targetIds,
        workspaceId,
        assetIds,
        workflow,
        jobHistory,
        priority,
        isSaveRawResult,
        jobName,
        isPublishEvent,
        jobRunType,
      });
    }

    const jobRepo = this.dataSource.getRepository(Job);
    const jobsToInsert: Job[] = [];
    // Stored with its secrets encrypted; decrypted again at dispatch.
    const storedConfig = isConnector
      ? await this.toolConfigProfilesService.sealJobConfig(
          workspaceId,
          tool.name,
          mergedConfig ?? config,
        )
      : null;

    // Which jobs to create: the step's input kinds (its own `input`, else
    // the category's) over the run's scope. A tool only ever receives assets
    // of the target types it declares, so a host scanner never sees a
    // repository (and vice versa). A step with nothing to take creates no job
    // and is skipped. See step-inputs.ts.
    const inputs = resolveStepInputs(tool.name, categorySpec, input);
    const loaded = await this.stepScope.load(inputs, {
      targetIds,
      assetIds,
      assetServiceIds,
      workspaceId,
      targetTypes: resolveToolTargetTypes(categorySpec),
    });
    const defaultCommand = builtInTools.find(
      (t) => t.name === tool.name,
    )?.command;

    for (const planned of planStepInputs(inputs, loaded.scope)) {
      const assetService = planned.serviceId
        ? loaded.services.get(planned.serviceId)
        : undefined;
      jobsToInsert.push(
        jobRepo.create({
          id: randomUUID(),
          asset: loaded.assets.get(planned.assetId),
          assetService,
          jobName: tool.name,
          status: JobStatus.PENDING,
          category: jobCategory,
          tool,
          priority: priority ?? 4,
          jobHistory,
          command: isConnector
            ? undefined
            : bindingCommand(defaultCommand ?? '', planned.commandValues),
          inputs: isConnector ? planned.connectorInputs : null,
          configProfileId: isConnector ? configProfileId : undefined,
          config: storedConfig,
          isSaveRawResult: isSaveRawResult ?? false,
          isPublishEvent,
        } as DeepPartial<Job>),
      );
    }

    // Only node-mode workers claim connector jobs; subdomains/http_probe ones
    // also need the structured-data capability, screenshot ones the
    // finding-data one (see JobDispatchService). Without one the jobs would
    // sit PENDING until the pending-expiry cron, with no error shown. Checked only once there are
    // jobs: a step with no inputs is skipped by the workflow runner, not failed.
    if (isConnector && jobsToInsert.length > 0) {
      const failedJob = (message: string) =>
        this.persistFailedConfigJob({
          tool,
          category: jobCategory,
          workflow,
          jobHistory,
          jobRunType,
          jobName,
          configProfileId,
          config,
          workspaceId,
          message,
          logMessage: message,
        });
      if (
        !(await this.toolsService.hasConnectorWorker(workspaceId, {
          structuredData: false,
        }))
      ) {
        await failedJob(NO_CONNECTOR_WORKER_MESSAGE);
        throw new InvalidInputError(NO_CONNECTOR_WORKER_MESSAGE);
      }
      if (
        STRUCTURED_CONNECTOR_CATEGORIES.includes(jobCategory) &&
        !(await this.toolsService.hasConnectorWorker(workspaceId, {
          structuredData: true,
        }))
      ) {
        await failedJob(NO_STRUCTURED_CONNECTOR_WORKER_MESSAGE);
        throw new InvalidInputError(NO_STRUCTURED_CONNECTOR_WORKER_MESSAGE);
      }
      if (
        SINGLE_DATA_FROM_FINDINGS_CATEGORIES.includes(jobCategory) &&
        !(await this.toolsService.hasConnectorWorker(workspaceId, {
          singleDataFromFindings: true,
        }))
      ) {
        await failedJob(NO_SINGLE_DATA_CONNECTOR_WORKER_MESSAGE);
        throw new InvalidInputError(NO_SINGLE_DATA_CONNECTOR_WORKER_MESSAGE);
      }
    }

    // Step 4: save all jobs
    if (jobsToInsert.length > 0) {
      if (manager) {
        // The caller's transaction commits these jobs and announces them. A
        // savepoint keeps a failed insert from aborting that transaction.
        await manager.transaction((savepoint) =>
          this.insertJobs(savepoint.getRepository(Job), jobsToInsert),
        );
      } else {
        // Every chunk commits at once under the run lock, as in `advance`:
        // a `cancelJobHistory` committing between autocommitted chunks left the
        // later ones pending, and a worker scanned a cancelled run. NO KEY
        // UPDATE, since the inserts' FK KEY SHARE on this row would deadlock
        // against FOR UPDATE. The cost: the inserts also hold KEY SHARE on
        // their assets until the commit, so a target delete waits for the
        // whole step, and a deadlock rolls the whole step back, not one chunk.
        const inserted = await this.dataSource.transaction(async (tx) => {
          const run = await tx
            .createQueryBuilder(JobHistory, 'job_history')
            .setLock('for_no_key_update', undefined, ['job_history'])
            .where('job_history.id = :id', { id: jobHistory.id })
            .getOne();
          if (run?.isCompleted) return false;
          await this.insertJobs(tx.getRepository(Job), jobsToInsert);
          return true;
        });
        if (!inserted) return [];
        this.notifyJobsAvailable(workspaceId);
      }
    }

    return jobsToInsert;
  }

  /** Inserts in chunks: one statement for a big step overflows bind parameters. */
  private async insertJobs(repo: Repository<Job>, jobs: Job[]): Promise<void> {
    for (let start = 0; start < jobs.length; start += JOB_INSERT_CHUNK) {
      // Entities, not partials: their relations are already loaded rows, and
      // insert() writes just their ids. TypeORM's partial type rejects them.
      await repo.insert(
        jobs.slice(start, start + JOB_INSERT_CHUNK) as QueryDeepPartialEntity<Job>[],
      );
    }
  }

  /**
   * Persists a FAILED job row + JobErrorLog when connector config resolution
   * fails (e.g. orphan configProfileId). The job references no asset — it
   * exists so the job-log UI surfaces the dispatch failure. Linked to a
   * JobHistory (created if absent) for workflow grouping.
   */
  private async persistFailedConfigJob(args: {
    tool: CreateJobs['tool'];
    category: ToolCategory;
    workflow: CreateJobs['workflow'];
    jobHistory?: CreateJobs['jobHistory'];
    jobRunType: CreateJobs['jobRunType'];
    jobName: CreateJobs['jobName'];
    configProfileId: CreateJobs['configProfileId'];
    config: CreateJobs['config'];
    workspaceId?: string;
    message: string;
    /** Error-log text; defaults to the `[config-profile]` diagnostic line. */
    logMessage?: string;
  }): Promise<Job> {
    const {
      tool,
      category,
      workflow,
      jobHistory: existingJobHistory,
      jobRunType,
      jobName,
      configProfileId,
      config,
      workspaceId,
      message,
      logMessage,
    } = args;

    let jobHistory = existingJobHistory;
    if (!jobHistory) {
      jobHistory = this.jobHistoryRepo.create({
        workflow,
        jobRunType,
        jobHistoryName: jobName,
      });
      await this.jobHistoryRepo.save(jobHistory);
    }

    const jobRepo = this.dataSource.getRepository(Job);
    const failedJob = jobRepo.create({
      id: randomUUID(),
      status: JobStatus.FAILED,
      category,
      tool,
      priority: tool.priority ?? JobPriority.BACKGROUND,
      jobHistory,
      configProfileId,
      // The job never runs, so a config that cannot be sealed is dropped.
      config: workspaceId
        ? await this.toolConfigProfilesService
            .sealJobConfig(workspaceId, tool.name, config)
            .catch(() => null)
        : null,
      completedAt: new Date(),
    } as DeepPartial<Job>);
    await jobRepo.save(failedJob);

    await this.jobErrorLogRepo.save({
      job: failedJob,
      logMessage:
        logMessage ??
        `[config-profile] ${tool.name}: ${message} (profileId=${configProfileId ?? 'none'}, workspace=${workspaceId ?? 'unknown'})`,
      payload: JSON.stringify({
        tool: tool.name,
        configProfileId: configProfileId ?? null,
        workspaceId: workspaceId ?? null,
        reason: message,
      }),
    });

    return failedJob;
  }

  /**
   * Updates the result of a job with the given worker ID.
   * @param workerId the ID of the worker that ran the job
   * @param dto the data transfer object containing the result of the job
   * @returns an object with the worker ID and result of the job
   */
  public async updateResult(
    workerId: string,
    dto: UpdateResultDto,
  ): Promise<{ jobId: string; queueId: string }> {
    const fileName = `${dto.jobId}-${Date.now()}.json`;
    const { path: resultRef } = await this.storageService.uploadFile(
      fileName,
      Buffer.from(JSON.stringify(dto.data)),
      'job-results',
    );

    const bullJob = await this.jobResultQueue.add(
      BullMQName.JOB_RESULT,
      {
        workerId,
        jobId: dto.jobId,
        resultRef,
        runGeneration: dto.runGeneration,
      },
      {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );

    return { jobId: bullJob.id ?? '', queueId: bullJob.queueName };
  }

  /**
   * Updates the result of a job by category.
   * @param workerId the ID of the worker that ran the job
   * @param dto the category-specific result data
   * @param category the tool category
   * @returns an object with the worker ID and result of the job
   */
  public async updateResultByCategory(
    workerId: string,
    dto: BaseResultDto,
    category: ToolCategory,
  ): Promise<{ jobId: string; queueId: string }> {
    const fileName = `${dto.jobId}-${Date.now()}.json`;
    const { path: resultRef } = await this.storageService.uploadFile(
      fileName,
      Buffer.from(JSON.stringify(dto)),
      'job-results',
    );

    const queueId =
      typeof dto.runGeneration === 'number'
        ? `${dto.jobId}-${dto.runGeneration}-${workerId}`
        : undefined;
    const bullJob = await this.jobResultQueue.add(
      BullMQName.JOB_RESULT,
      {
        workerId,
        jobId: dto.jobId,
        resultRef,
        category,
        runGeneration: dto.runGeneration,
      },
      {
        // A worker whose call timed out sends the same report again. While the
        // first is still queued or being stored, BullMQ ignores the second.
        ...(queueId && { jobId: queueId }),
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    if (queueId) {
      await this.dropIgnoredResultFile(queueId, resultRef, fileName);
    }

    return { jobId: bullJob.id ?? '', queueId: bullJob.queueName };
  }

  /**
   * Deletes the file of a report BullMQ ignored as a repeat: the processor only
   * knows the file of the first. Never fails the report, which core has.
   */
  private async dropIgnoredResultFile(
    queueId: string,
    resultRef: string,
    fileName: string,
  ): Promise<void> {
    try {
      const queued = (await this.jobResultQueue.getJob(queueId)) as
        | { data?: { resultRef?: string } }
        | undefined;
      // Gone already: it was processed, or is a later report's. Either way
      // nothing tells whose file it used, and the cleanup job takes leftovers.
      const used = queued?.data?.resultRef;
      if (used && used !== resultRef) {
        await this.storageService.deleteFile(fileName, 'job-results');
      }
    } catch (error) {
      this.logger.warn(
        `Could not check for a repeated result ${resultRef}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Fails a job its claimer must not run (see `secretReleaseDenial`). Like
   * `handleJobError`, only an IN_PROGRESS job changes, so a cancel wins.
   * Retries are spent too: the stale-worker sweep requeues FAILED jobs below
   * `JOB_MAX_RETRIES`, and a refused dispatch would only be refused again.
   * Never lowered: `retryCount` is the run a cancel names (#1015), and a run
   * number handed out twice would let a stale cancel stop the later run.
   */
  public async failUndispatchableJob(
    jobId: string,
    reason: string,
  ): Promise<void> {
    await this.repo.update(
      { id: jobId, status: JobStatus.IN_PROGRESS },
      {
        status: JobStatus.FAILED,
        retryCount: () => `GREATEST("retryCount", ${JOB_MAX_RETRIES})`,
      },
    );
    await this.jobErrorLogRepo.save({
      job: { id: jobId } as Job,
      logMessage: reason,
      payload: '{}',
    });
  }

  public async handleJobError(dto: UpdateResultDto, job: Job, error: Error) {
    // Conditional write, mirroring the success path: a job that was cancelled
    // (or re-run) while this failure was in flight must KEEP that outcome. A
    // worker legitimately reports an error when its execution is torn down by a
    // cancellation, so an unconditional save here would turn every user cancel
    // into a failure. The run is part of the condition: a re-run already
    // claimed again is IN_PROGRESS too. A claim being failed before dispatch
    // carries no retryCount and has no earlier run to confuse it with.
    const run =
      job.retryCount === undefined ? {} : { retryCount: job.retryCount };
    const failed = await this.repo.update(
      { id: job.id, status: JobStatus.IN_PROGRESS, ...run },
      {
        status: JobStatus.FAILED,
        // Not `job.retryCount + 1`: that read is not locked, and the run
        // number must only rise (#1015).
        retryCount: () => '"retryCount" + 1',
      },
    );

    if (!failed.affected) {
      this.logger.warn(
        `Job ${job.id} left IN_PROGRESS before its failure was applied; keeping its current status`,
      );
      // A failure of an earlier run is not the current run's error.
      if (
        job.retryCount !== undefined &&
        !(await this.repo.exists({ where: { id: job.id, ...run } }))
      ) {
        return;
      }
    }

    // Deduplicate error logs - only create new log if message differs from last error
    const lastErrorLog = await this.jobErrorLogRepo.findOne({
      where: { jobId: job.id },
      order: { createdAt: 'DESC' },
    });

    if (!lastErrorLog || lastErrorLog.logMessage !== error.message) {
      await this.jobErrorLogRepo.save({
        job,
        logMessage: error.message,
        payload: JSON.stringify(dto.data),
      });
    }
  }

  /**
   * Notes on a completed job why its result is incomplete, where the console
   * shows a job's errors. Never throws: the result itself is stored.
   */
  public async recordPartialResult(job: Job, reason: string): Promise<void> {
    try {
      await this.jobErrorLogRepo.save({
        job,
        logMessage: `Incomplete result: the scan stopped early (${reason})`,
        payload: '',
      });
    } catch (error) {
      this.logger.error(
        `Could not note the incomplete result of job ${job.id} (${reason}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Find job for update
   * @param workerId
   * @param jobId
   * @returns
   */
  public async findJobForUpdate(workerId: string, jobId: string) {
    return this.repo.findOne({
      where: {
        workerId,
        id: jobId,
        status: JobStatus.IN_PROGRESS,
      },
      // Runs once per result: the run row is enough (`id` for the engine,
      // `projectId` for provenance). Its workflow, content included, is not.
      relations: {
        asset: {
          target: true,
        },
        jobHistory: true,
        tool: true,
        assetService: true,
      },
    });
  }

  /**
   * Verifies that a job exists and belongs to the specified workspace
   * @param jobId the ID of the job to verify
   * @param workspaceId the ID of the workspace to check against
   * @returns the job if it exists and belongs to the workspace
   * @throws NotFoundException if job not found in workspace
   */
  private async verifyJobBelongsToWorkspace(
    jobId: string,
    workspaceId: string,
  ): Promise<Job> {
    try {
      const job = await this.repo
        .createQueryBuilder('job')
        .innerJoin('job.asset', 'asset')
        .innerJoin('asset.target', 'target')
        .innerJoin('target.workspace', 'workspace')
        .where('job.id = :jobId', { jobId })
        .andWhere('workspace.id = :workspaceId', { workspaceId })
        .getOne();

      if (!job) {
        throw new NotFoundError('Job not found in workspace');
      }

      return job;
    } catch (error) {
      // If it's already a NotFoundException, re-throw it
      if (isNotFound(error)) {
        throw error;
      }
      // For other errors (like database errors), re-throw them as-is
      throw error;
    }
  }

  public async reRunJob(
    workspaceId: string,
    jobId: string,
  ): Promise<{ message: string }> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // Verify job exists and belongs to workspace
      await this.verifyJobBelongsToWorkspace(jobId, workspaceId);

      // A re-run keeps the job id; retryCount is its run number, which the
      // claim sends to the worker and a cancel names (#1015). Raised in SQL,
      // so two re-runs racing never get the same one.
      // A queued or running job is left alone: its worker could claim the new
      // run while the old one still runs, and the old result, matched by job
      // and worker only, would complete the new run.
      const rerun = await queryRunner.manager.update(
        Job,
        {
          id: jobId,
          status: Not(In([JobStatus.PENDING, JobStatus.IN_PROGRESS])),
        },
        { status: JobStatus.PENDING, retryCount: () => '"retryCount" + 1' },
      );
      if (!rerun.affected) {
        throw new ConflictError(JOB_STILL_ACTIVE_MESSAGE);
      }

      await queryRunner.commitTransaction();
      this.notifyJobsAvailable(workspaceId);

      return { message: 'Job re-run successfully' };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Nudge workers that can claim in this workspace to pull now instead of
   * waiting out their idle poll. Fire-and-forget: the jobs are already saved,
   * and a lost hint only delays pickup by one poll interval. Public for
   * callers that commit jobs on their own transaction (`createNewJob` with a
   * manager): they call it once the jobs are committed.
   */
  public notifyJobsAvailable(workspaceId: string | undefined): void {
    if (!workspaceId) return;
    this.workerStreamRegistry
      .publishJobsAvailable(workspaceId)
      .catch((error: unknown) =>
        this.logger.warn(
          `Failed to publish jobs-available for workspace ${workspaceId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        ),
      );
  }

  public async cancelJob(
    workspaceId: string,
    jobId: string,
  ): Promise<DefaultMessageResponseDto> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // Verify job exists and belongs to workspace
      await this.verifyJobBelongsToWorkspace(jobId, workspaceId);

      // Read the job under its row lock: a claim committing right now
      // (PENDING -> IN_PROGRESS) holds it, so this waits and sees the claiming
      // worker instead of a pending job nobody would be told to stop, and no
      // claim can take the job before the cancel commits.
      const job = await queryRunner.manager.findOne(Job, {
        where: { id: jobId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!job) {
        throw new NotFoundError('Job not found in workspace');
      }
      // A finished job keeps its real outcome; there is nothing to stop. A
      // FAILED one the sweep would requeue is not finished: left FAILED it
      // runs again within a minute. It has an asset: the tenant check joined it.
      const retried =
        job.status === JobStatus.FAILED &&
        isRetriedFailedJob({ retryCount: job.retryCount, hasAsset: true });
      if (
        job.status !== JobStatus.PENDING &&
        job.status !== JobStatus.IN_PROGRESS &&
        !retried
      ) {
        await queryRunner.rollbackTransaction();
        return { message: JOB_ALREADY_FINISHED_MESSAGE };
      }
      // Capture the execution owner BEFORE the overwrite: a job that was
      // in_progress is being executed right now, and this id is the only way to
      // reach the worker holding that execution.
      const workerId = job.workerId;
      const wasRunning = job.status === JobStatus.IN_PROGRESS;
      // The run this cancel stops. Under the lock it is the claim's: the run
      // only changes with the job leaving IN_PROGRESS.
      const runGeneration = job.retryCount;

      await queryRunner.manager.update(
        Job,
        { id: jobId },
        { status: JobStatus.CANCELLED },
      );

      await queryRunner.commitTransaction();

      // Flipping the DB status alone stops nothing: the connector container
      // keeps running until its own timeout. Ask the owning worker to stop via
      // its bidirectional stream. Publication is best-effort — the cancel itself
      // already succeeded, and an unreachable stream only means the scan stops on
      // its timeout instead.
      if (wasRunning && workerId) {
        try {
          await this.workerStreamRegistry.publishCancel({
            workerId,
            jobId,
            reason: 'cancelled by user',
            runGeneration,
          });
        } catch (error) {
          this.logger.warn(
            `Failed to publish cancel for job ${jobId} to worker ${workerId}: ${
              error instanceof Error ? error.message : 'unknown error'
            }`,
          );
        }
      }

      return { message: 'Job cancelled successfully' };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Cancels a whole run: every job still to finish (pending, in progress, or
   * failed with a retry coming) becomes CANCELLED; finished jobs keep their
   * result. The run is closed (`isCompleted`) and the steps it never
   * dispatched are marked `run-cancelled`, which the status rollups read as
   * cancelled even when no job was left to cancel.
   *
   * A run with no job to cancel and no step waiting is left untouched
   * (`RUN_ALREADY_FINISHED_MESSAGE`): its last jobs may have finished without
   * the engine having seen them yet, and closing it would mark their step
   * cancelled and swallow `WORKFLOW_END`. `closeRun` closes it anyway, for a
   * run the engine will never complete (banned workspace).
   */
  public async cancelJobHistory(
    workspaceId: string,
    jobHistoryId: string,
    { closeRun = false }: { closeRun?: boolean } = {},
  ): Promise<DefaultMessageResponseDto> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // Histories created outside a workflow have no workspace relation, so the
      // tenant check falls back to the targets of their jobs. A missing history
      // simply fails this check.
      const belongsToWorkspace = await queryRunner.manager
        .createQueryBuilder(JobHistory, 'jobHistory')
        .leftJoin('jobHistory.workflow', 'workflow')
        .leftJoin('workflow.workspace', 'workflowWorkspace')
        .leftJoin('jobHistory.jobs', 'job')
        .leftJoin('job.asset', 'asset')
        .leftJoin('asset.target', 'target')
        .where('jobHistory.id = :jobHistoryId', { jobHistoryId })
        .andWhere(
          '(workflowWorkspace.id = :workspaceId OR target.workspaceId = :workspaceId)',
          { workspaceId },
        )
        .getExists();

      if (!belongsToWorkspace) {
        throw new NotFoundError('Job history not found in workspace');
      }

      // Lock the run first, in the order `advance` takes it (run, then jobs):
      // an advance committing the next step's jobs is waited for, and none can
      // insert more before `isCompleted` commits. NO KEY UPDATE, like
      // `advance`, so the FK KEY SHARE of job inserts does not deadlock on it.
      const history = await queryRunner.manager
        .createQueryBuilder(JobHistory, 'job_history')
        .setLock('for_no_key_update', undefined, ['job_history'])
        .where('job_history.id = :jobHistoryId', { jobHistoryId })
        .getOne();

      // Then lock every job of the run: a claim committing now holds its row,
      // so this waits for it, and no claim, result or requeue can change one
      // before the cancel commits. Unfiltered: a status filter would miss a job
      // about to fail and be requeued. Counted, not returned, so a run of
      // 50,000 jobs costs no transfer.
      const [{ count: jobsInRun }] = (await queryRunner.query(
        `SELECT count(*) FROM (
           SELECT 1 FROM jobs WHERE "jobHistoryId" = $1 FOR UPDATE
         ) locked`,
        [jobHistoryId],
      )) as { count: string }[];

      // Capture which jobs are executing right now BEFORE the bulk update: only
      // those need a stop signal, and their status is lost once flipped. This
      // statement sees the claims the lock above waited for.
      const running = await queryRunner.manager
        .createQueryBuilder(Job, 'job')
        .select('job.id', 'jobId')
        .addSelect('job.workerId', 'workerId')
        .addSelect('job.retryCount', 'retryCount')
        .where('job."jobHistoryId" = :jobHistoryId', { jobHistoryId })
        .andWhere('job.status = :status', { status: JobStatus.IN_PROGRESS })
        .andWhere('job.workerId IS NOT NULL')
        .getRawMany<{ jobId: string; workerId: string; retryCount: number }>();

      // Only what would still run. A failed job the sweep would requeue
      // (`isRetriedFailedJob`) is one of those; it keeps its completedAt.
      const result = await queryRunner.manager
        .createQueryBuilder()
        .update(Job)
        .set({
          status: JobStatus.CANCELLED,
          completedAt: () => 'COALESCE("completedAt", now())',
        })
        .where('"jobHistoryId" = :jobHistoryId', { jobHistoryId })
        .andWhere(
          '(status IN (:...active) OR (status = :failed AND "retryCount" < :maxRetries AND "assetId" IS NOT NULL))',
          {
            active: [JobStatus.PENDING, JobStatus.IN_PROGRESS],
            failed: JobStatus.FAILED,
            maxRetries: JOB_MAX_RETRIES,
          },
        )
        .execute();

      // Nothing to stop: no job was cancelled and no step is waiting. An open
      // run with jobs is the engine's (or its reconciler's) to complete; one
      // with none was cancelled before its first dispatch.
      const waiting = Object.values(history?.steps ?? {}).some(
        (step) => step.status === 'pending',
      );
      const leftToEngine = !closeRun && Number(jobsInRun) > 0;
      if (
        history &&
        !result.affected &&
        !waiting &&
        (history.isCompleted || leftToEngine)
      ) {
        await queryRunner.rollbackTransaction();
        return { message: RUN_ALREADY_FINISHED_MESSAGE };
      }

      // Close the run out. `isCompleted` is the engine's hard stop: without it a
      // straggler job result could dispatch another step of a run the user just
      // cancelled. Steps that never ran get an explicit reason so the run detail
      // view does not show them as still pending.
      if (history) {
        let steps = history.steps ?? {};
        for (const [stepName, stepState] of Object.entries(steps)) {
          if (
            stepState.status === 'pending' ||
            stepState.status === 'dispatched'
          ) {
            steps = withStepSkipped(steps, stepName, 'run-cancelled');
          }
        }
        await queryRunner.manager.update(
          JobHistory,
          { id: jobHistoryId },
          { steps, isCompleted: true },
        );
      }

      await queryRunner.commitTransaction();

      // Stop whatever is still executing. One event per job, all published after
      // the commit so a worker never tears down work the database still records
      // as running. Best-effort per job — a dead stream falls back to timeout.
      // Concurrent: with Redis down each publish retries for seconds, and in
      // turn a run with many running jobs held the request for minutes.
      await Promise.all(
        (running ?? []).map(({ jobId, workerId, retryCount }) =>
          this.workerStreamRegistry
            .publishCancel({
              workerId,
              jobId,
              reason: 'run cancelled by user',
              runGeneration: retryCount,
            })
            .catch((error: unknown) =>
              this.logger.warn(
                `Failed to publish cancel for job ${jobId} to worker ${workerId}: ${
                  error instanceof Error ? error.message : 'unknown error'
                }`,
              ),
            ),
        ),
      );

      return {
        message: `Cancelled run: ${result.affected ?? 0} job(s) stopped`,
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  public async deleteJob(
    workspaceId: string,
    jobId: string,
  ): Promise<DefaultMessageResponseDto> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // Verify job exists and belongs to workspace
      const job = await this.verifyJobBelongsToWorkspace(jobId, workspaceId);

      // Delete the job
      await queryRunner.manager.remove(job);

      await queryRunner.commitTransaction();

      return { message: 'Job deleted successfully' };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }
}
