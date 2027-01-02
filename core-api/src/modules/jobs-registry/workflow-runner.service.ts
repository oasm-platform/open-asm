import {
  type DataKind,
  EventTriggerType,
  JobRunType,
  JobStatus,
} from '@/common/enums/enum';
import {
  Injectable,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, type QueryRunner } from 'typeorm';
import { Tool } from '../tools/entities/tools.entity';
import { ToolsService } from '../tools/tools.service';
import { Workflow } from '../workflows/entities/workflow.entity';
import {
  buildWorkflowGraph,
  filterGraphByAssetsDiscovery,
  planAdvance,
  reconcileStepStates,
  withResolvedCategories,
  withStepDispatched,
  withStepFailed,
  withStepSkipped,
  type StepJobSummary,
  type WorkflowGraph,
  type WorkflowRunScope,
} from '../workflows/workflow-graph';
import { resolveToolCategory } from '../tools/tool-categories';
import { isWorkspaceBanned } from '../workspaces/workspace-ban';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { JobHistory } from './entities/job-history.entity';
import { Job } from './entities/job.entity';
import { JobsRegistryService } from './jobs-registry.service';
import { RunAdvanceGate } from './run-advance-gate';
import { MAX_CONCURRENT_RUN_ADVANCES } from '@/common/constants/app.constants';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';

export interface StartRunInput {
  workflow: Workflow;
  workspaceId: string;
  jobName: string;
  jobRunType?: JobRunType;
  /** Scope of an event-triggered run: every step fans out to the target's assets. */
  targetIds?: string[];
  /** Scope of a project run: every step stays inside the selected assets. */
  assetIds?: string[];
  /** Project that started the run (run provenance). */
  projectId?: string;
  /** The project workflow binding the run belongs to. */
  projectWorkflowId?: string;
  /** The project trigger that started it; absent for a manual run. */
  triggerId?: string;
  /** The run whose event started it, and how many hops that makes. */
  causedByRunId?: string;
  chainDepth?: number;
}

/**
 * The schedule a run belongs to: a target's scan schedule (workflow + target)
 * or a project cron trigger (binding + trigger).
 */
export type UnfinishedRunQuery =
  | { workflowId: string; targetId: string }
  | { projectWorkflowId: string; triggerId: string };

export interface StartRunResult {
  /** `null` when the workflow had nothing runnable (all steps skipped). */
  jobHistory: JobHistory | null;
  dispatched: number;
}

/** Everything the engine needs to know about a workflow, resolved once. */
interface RunGraph {
  graph: WorkflowGraph;
  toolsByRun: Map<string, Tool>;
  /** Steps removed by the workspace assets-discovery switch. */
  droppedSteps: string[];
}

/**
 * Drives a workflow run: dispatches steps whose `needs` are satisfied and keeps
 * the run's step state (`job_histories.steps`) in sync.
 *
 * Steps without `needs` are dispatched together (parallel); a step whose
 * dependency failed is skipped, and the skip cascades. All state transitions
 * happen under a `FOR UPDATE` lock on the run row, so two jobs finishing at the
 * same instant cannot double-dispatch a step or complete a run too early.
 */
@Injectable()
export class WorkflowRunnerService {
  private readonly logger = new Logger(WorkflowRunnerService.name);
  /** Every `advance` runs through it; see `RunAdvanceGate`. */
  private readonly gate = new RunAdvanceGate(MAX_CONCURRENT_RUN_ADVANCES);

  constructor(
    private readonly dataSource: DataSource,
    private readonly jobsRegistryService: JobsRegistryService,
    private readonly toolsService: ToolsService,
    private readonly workspaceService: WorkspacesService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Starts a run for a workflow (refused with ForbiddenError while the
   * workspace is banned): creates its single `JobHistory`, snapshots the
   * run scope, emits `WORKFLOW_START` (once per run) and dispatches every root
   * step.
   */
  public async startRun(input: StartRunInput): Promise<StartRunResult> {
    // Every workflow run starts here, so a banned workspace cannot open a run
    // whichever caller asks. createNewJob gates the jobs themselves.
    await this.workspaceService.assertNotBanned(input.workspaceId);

    const context = await this.buildRunGraph(input.workflow, input.workspaceId);
    if (context.graph.steps.length === 0) {
      this.logger.warn(
        `Workflow ${input.workflow.id} has no runnable steps; nothing was dispatched`,
      );
      return { jobHistory: null, dispatched: 0 };
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let jobHistory: JobHistory;
    try {
      jobHistory = queryRunner.manager.create(JobHistory, {
        workflow: input.workflow,
        jobRunType: input.jobRunType,
        jobHistoryName: input.jobName,
        isCompleted: false,
        steps: {},
        scope: this.buildScope(input.targetIds, input.assetIds),
        projectId: input.projectId ?? null,
        projectWorkflowId: input.projectWorkflowId ?? null,
        triggerId: input.triggerId ?? null,
        causedByRunId: input.causedByRunId ?? null,
        chainDepth: input.chainDepth ?? 0,
      });
      await queryRunner.manager.save(jobHistory);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }

    // Exactly one start event per run — the statistics snapshot listener keys
    // off it and would otherwise overwrite its own baseline.
    this.eventEmitter.emit(EventTriggerType.WORKFLOW_START, {
      workflow: input.workflow,
      workspaceId: input.workspaceId,
      targetIds: input.targetIds,
      assetIds: input.assetIds,
      jobHistory,
      jobName: input.jobName,
      jobRunType: input.jobRunType,
    });

    const { dispatched } = await this.gate.limit(() =>
      this.advance(jobHistory.id, context),
    );
    return { jobHistory, dispatched };
  }

  /**
   * The newest run of a schedule that still has a pending or running job, or
   * `null`. Scheduled ticks use it to skip instead of stacking a new run on
   * one nobody has finished (#936). A run left open with no live job does not
   * count: the reconciler finishes it, and it must not hold the schedule off.
   * No workspace filter: pass only ids already resolved inside the caller's
   * workspace, never a client-supplied one.
   */
  public async findUnfinishedRun(
    query: UnfinishedRunQuery,
  ): Promise<string | null> {
    const [match, params] =
      'workflowId' in query
        ? [
            `h."workflowId" = $1
              AND h.scope -> 'targetIds' @> jsonb_build_array($2::text)`,
            [query.workflowId, query.targetId],
          ]
        : [
            `h."projectWorkflowId" = $1 AND h."triggerId" = $2`,
            [query.projectWorkflowId, query.triggerId],
          ];
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT h.id
         FROM job_histories h
        WHERE h."isCompleted" = false
          AND ${match}
          AND EXISTS (SELECT 1 FROM jobs j
                       WHERE j."jobHistoryId" = h.id
                         AND j.status IN ('pending', 'in_progress'))
        ORDER BY h."createdAt" DESC
        LIMIT 1`,
      params,
    );
    return rows[0]?.id ?? null;
  }

  /**
   * Starts a fresh run from the workflow and scope of an existing run. Used by
   * the run page's "Retry" action; the original run is left untouched so its
   * result and log stay auditable.
   */
  public async retryRun(
    workspaceId: string,
    jobHistoryId: string,
  ): Promise<{ jobHistoryId: string; message: string }> {
    const history = await this.dataSource
      .getRepository(JobHistory)
      .createQueryBuilder('history')
      .innerJoinAndSelect('history.workflow', 'workflow')
      .innerJoin('workflow.workspace', 'workspace')
      .where('history.id = :id', { id: jobHistoryId })
      .andWhere('workspace.id = :workspaceId', { workspaceId })
      .getOne();

    if (!history) {
      throw new NotFoundError('Job history not found in workspace');
    }

    const result = await this.startRun({
      workflow: history.workflow,
      workspaceId,
      jobName: `Retry - ${history.jobHistoryName ?? history.workflow.name}`,
      jobRunType: JobRunType.MANUAL,
      targetIds: history.scope?.targetIds,
      assetIds: history.scope?.assetIds,
    });

    if (!result.jobHistory) {
      throw new InvalidInputError('This workflow has no runnable steps');
    }

    return {
      jobHistoryId: result.jobHistory.id,
      message: `Run started with ${result.dispatched} step(s)`,
    };
  }

  /**
   * Called when one job of a run reaches a terminal state. Never throws: a
   * failure here must not turn a completed job into a failed one — the next
   * completion retries the advance.
   */
  public async onJobTerminal(job: Job): Promise<void> {
    const jobHistoryId = job?.jobHistory?.id;
    if (!jobHistoryId) return;

    try {
      // Until its step drains, a finished job changes nothing the engine acts
      // on: skip the run lock and the aggregate over every job of the run.
      if (await this.stepStillRunning(jobHistoryId, job)) return;
      // Jobs finishing together all see the step drained: one pass per run
      // at a time on this instance, the rest folded into one more pass.
      await this.gate.coalesce(jobHistoryId, async () => {
        await this.advance(jobHistoryId);
      });
    } catch (error) {
      this.logger.error(
        `Failed to advance run ${jobHistoryId} after job ${job?.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Whether the finished job's step (its tool and category in the run) still
   * has a pending or in-progress job. Runs after the job's terminal status was
   * committed, so of two last jobs finishing together the later probe always
   * sees the other one finished: at least one of them advances the run. A job
   * that does not name its step is treated as drained.
   */
  private async stepStillRunning(jobHistoryId: string, job: Job): Promise<boolean> {
    const toolId = job.tool?.id;
    if (!toolId || !job.category) return false;
    const row: unknown = await this.dataSource
      .getRepository(Job)
      .createQueryBuilder('job')
      .select('1', 'one')
      .where('job."jobHistoryId" = :jobHistoryId', { jobHistoryId })
      .andWhere('job."toolId" = :toolId', { toolId })
      .andWhere('job.category = :category', { category: job.category })
      .andWhere('job.status IN (:...active)', {
        active: [JobStatus.PENDING, JobStatus.IN_PROGRESS],
      })
      .limit(1)
      .getRawOne();
    return row !== undefined;
  }

  /** Recomputes the run and dispatches whatever became ready. */
  public async advanceRun(jobHistoryId: string): Promise<void> {
    await this.gate.limit(() => this.advance(jobHistoryId));
  }

  /**
   * Advances a run. When the run's workspace has been banned, it dispatches
   * nothing and cancels the run instead, so its pending jobs never reach a
   * worker. The cancel runs after the run lock is released: it takes its own
   * transaction on the same row.
   */
  private async advance(
    jobHistoryId: string,
    prebuilt?: RunGraph,
  ): Promise<{ dispatched: number; completed: boolean }> {
    const { bannedWorkspaceId, ...result } = await this.advanceLocked(
      jobHistoryId,
      prebuilt,
    );
    if (!bannedWorkspaceId) return result;

    try {
      // Closed even with nothing left to stop: a banned run is never advanced.
      await this.jobsRegistryService.cancelJobHistory(
        bannedWorkspaceId,
        jobHistoryId,
        { closeRun: true },
      );
    } catch (error) {
      this.logger.warn(
        `Run ${jobHistoryId} of banned workspace ${bannedWorkspaceId} was not cancelled: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
    return { dispatched: 0, completed: true };
  }

  private async advanceLocked(
    jobHistoryId: string,
    prebuilt?: RunGraph,
  ): Promise<{
    dispatched: number;
    completed: boolean;
    bannedWorkspaceId?: string;
  }> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let completionJob: Job | null = null;
    let dispatched = 0;
    let completed = false;
    let workspaceIdOfRun = '';

    try {
      const jobHistory = await queryRunner.manager
        .createQueryBuilder(JobHistory, 'job_history')
        // `FOR NO KEY UPDATE`, not `FOR UPDATE`: dispatching a step inserts job
        // rows whose FK check takes a FOR KEY SHARE lock on this very row, and
        // FOR UPDATE conflicts with it — that deadlocks the two connections
        // against each other. NO KEY UPDATE still serializes concurrent advances,
        // and the lock-table alias has to be lowercase (unquoted SQL folds it).
        .setLock('for_no_key_update', undefined, ['job_history'])
        .leftJoinAndSelect('job_history.workflow', 'workflow')
        .leftJoinAndSelect('workflow.workspace', 'workspace')
        .where('job_history.id = :id', { id: jobHistoryId })
        .getOne();

      if (!jobHistory?.workflow) {
        await queryRunner.rollbackTransaction();
        return { dispatched: 0, completed: false };
      }
      // A finished (or cancelled) run must never be advanced again.
      if (jobHistory.isCompleted) {
        await queryRunner.rollbackTransaction();
        return { dispatched: 0, completed: true };
      }

      const workflow = jobHistory.workflow;
      const workspaceId = workflow.workspace?.id ?? '';
      workspaceIdOfRun = workspaceId;
      if (isWorkspaceBanned(workflow.workspace)) {
        await queryRunner.rollbackTransaction();
        return { dispatched: 0, completed: false, bannedWorkspaceId: workspaceId };
      }
      const context =
        prebuilt ?? (await this.buildRunGraph(workflow, workflow.workspace?.id));
      const scope: WorkflowRunScope = jobHistory.scope ?? {};

      const summaries = await this.summarizeStepJobs(queryRunner, jobHistoryId);
      let state = reconcileStepStates(
        context.graph,
        jobHistory.steps ?? {},
        summaries,
      );
      for (const dropped of context.droppedSteps) {
        state = withStepSkipped(state, dropped, 'assets-discovery-off');
      }

      let isComplete = false;
      // Each pass turns at least one pending step terminal, so this terminates
      // in at most (number of steps + 1) passes.
      for (let pass = 0; pass <= context.graph.steps.length; pass++) {
        const plan = planAdvance(context.graph, state);
        for (const skip of plan.skip) {
          state = withStepSkipped(state, skip.id, skip.reason);
        }
        if (plan.dispatch.length === 0) {
          isComplete = plan.isComplete;
          break;
        }

        for (const step of plan.dispatch) {
          const tool = context.toolsByRun.get(step.run);
          if (!tool) {
            this.logger.warn(
              `Step "${step.name}" (${step.run}) failed: tool not found for workspace ${workspaceId || 'unknown'}`,
            );
            state = withStepFailed(state, step.id);
            continue;
          }

          try {
            // On the run's transaction: the step's jobs commit together with
            // its `dispatched` state, or not at all.
            const jobs = await this.jobsRegistryService.createNewJob(
              {
                tool,
                config: step.config,
                defaults: step.defaults,
                configProfileId: step.configProfileId,
                category: step.category,
                input: step.input,
                // Every step of a run reuses the scope captured at start, so a
                // subdomain step's newly discovered assets are picked up by the
                // next step while a project run stays inside its selection.
                targetIds: scope.targetIds,
                assetIds: scope.assetIds,
                workflow,
                jobHistory,
                priority: tool.priority,
                workspaceId,
              },
              { manager: queryRunner.manager },
            );

            if (jobs.length === 0) {
              state = withStepSkipped(state, step.id, 'no-inputs');
            } else {
              state = withStepDispatched(state, step.id, jobs.length);
              dispatched += jobs.length;
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.logger.warn(
              `Step "${step.name}" (${step.run}) failed to dispatch: ${message}`,
            );
            state = withStepFailed(state, step.id);
          }
        }
      }

      const activeJobs = await queryRunner.manager
        .createQueryBuilder(Job, 'job')
        .where('job."jobHistoryId" = :id', { id: jobHistoryId })
        .andWhere('job.status IN (:...statuses)', {
          statuses: [JobStatus.PENDING, JobStatus.IN_PROGRESS],
        })
        .getCount();

      const shouldComplete = isComplete && activeJobs === 0;

      await queryRunner.manager.update(
        JobHistory,
        { id: jobHistoryId },
        {
          steps: state,
          isCompleted: shouldComplete || jobHistory.isCompleted,
        },
      );

      if (shouldComplete) {
        completionJob = await this.loadCompletionJob(queryRunner, jobHistoryId);
      }

      await queryRunner.commitTransaction();
      completed = shouldComplete;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }

    // Workers hear about new jobs only once they are committed and claimable.
    if (dispatched > 0) {
      this.jobsRegistryService.notifyJobsAvailable(workspaceIdOfRun);
    }

    // Emitted after the commit so listeners never read uncommitted state.
    if (completionJob) {
      this.eventEmitter.emit(EventTriggerType.WORKFLOW_END, completionJob);
    }

    return { dispatched, completed };
  }

  /**
   * Resolves the run graph: parses the workflow, loads the tools so the caller
   * can dispatch without another round trip, resolves each step's category and
   * drops the SUBDOMAINS steps when the workspace has assets discovery disabled.
   */
  private async buildRunGraph(
    workflow: Workflow,
    workspaceId?: string,
  ): Promise<RunGraph> {
    const parsedGraph = buildWorkflowGraph(workflow.content);

    const runNames = [...new Set(parsedGraph.steps.map((step) => step.run))];
    const tools =
      runNames.length > 0
        ? await this.toolsService.getToolByNames({ names: runNames })
        : [];
    const toolsByRun = new Map<string, Tool>();
    for (const tool of tools) {
      if (tool.name) toolsByRun.set(tool.name, tool);
    }
    const effectiveInputs = new Map<string, DataKind[]>();
    const fullGraph = withResolvedCategories(parsedGraph, (step) => {
      const tool = toolsByRun.get(step.run);
      if (!tool) return undefined;
      try {
        const spec = resolveToolCategory(tool, step.category);
        effectiveInputs.set(step.id, spec.inputs);
        return spec.name;
      } catch {
        return undefined; // invalid category: dispatch fails the step with the reason
      }
    });

    let isAssetsDiscovery = true;
    if (workspaceId) {
      const config =
        await this.workspaceService.getWorkspaceConfigValue(workspaceId);
      isAssetsDiscovery = config.isAssetsDiscovery;
    }
    if (isAssetsDiscovery) {
      return { graph: fullGraph, toolsByRun, droppedSteps: [] };
    }

    const graph = filterGraphByAssetsDiscovery(
      fullGraph,
      false,
      (step) => effectiveInputs.get(step.id),
    );
    const kept = new Set(graph.steps.map((step) => step.id));
    return {
      graph,
      toolsByRun,
      droppedSteps: fullGraph.steps
        .filter((step) => !kept.has(step.id))
        .map((step) => step.id),
    };
  }

  private buildScope(
    targetIds?: string[],
    assetIds?: string[],
  ): WorkflowRunScope {
    const scope: WorkflowRunScope = {};
    if (targetIds?.length) scope.targetIds = targetIds;
    if (assetIds?.length) scope.assetIds = assetIds;
    return scope;
  }

  /** Per-step (tool + category) job rollup of the run, used to reconcile each step's state. */
  private async summarizeStepJobs(
    queryRunner: QueryRunner,
    jobHistoryId: string,
  ): Promise<StepJobSummary[]> {
    const rows = await queryRunner.manager
      .createQueryBuilder(Job, 'job')
      .innerJoin('job.tool', 'tool')
      .select('tool.name', 'tool')
      .addSelect('job.category', 'category')
      .addSelect('COUNT(*)', 'total')
      .addSelect(
        `MAX(COALESCE(job."completedAt", job."updatedAt")) FILTER (WHERE job.status IN ('${JobStatus.COMPLETED}', '${JobStatus.FAILED}', '${JobStatus.CANCELLED}', '${JobStatus.SKIPPED}'))`,
        'lastTerminalAt',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE job.status = '${JobStatus.PENDING}')`,
        'pending',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE job.status = '${JobStatus.IN_PROGRESS}')`,
        'inProgress',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE job.status = '${JobStatus.COMPLETED}')`,
        'completed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE job.status = '${JobStatus.FAILED}')`,
        'failed',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE job.status = '${JobStatus.CANCELLED}')`,
        'cancelled',
      )
      .where('job."jobHistoryId" = :id', { id: jobHistoryId })
      .groupBy('tool.name')
      .addGroupBy('job.category')
      .getRawMany<Record<string, string | Date>>();

    return rows.map((row) => {
      const lastTerminalAt = row['lastTerminalAt'];
      return {
        tool: String(row['tool']),
        category: String(row['category']),
        total: Number(row['total'] ?? 0),
        pending: Number(row['pending'] ?? 0),
        inProgress: Number(row['inProgress'] ?? 0),
        completed: Number(row['completed'] ?? 0),
        failed: Number(row['failed'] ?? 0),
        cancelled: Number(row['cancelled'] ?? 0),
        // pg hands timestamptz back as a Date; keep the summary a plain string.
        lastTerminalAt:
          lastTerminalAt instanceof Date
            ? lastTerminalAt.toISOString()
            : lastTerminalAt,
      };
    });
  }

  /** The job payload carried by `WORKFLOW_END` (statistics snapshot diff). */
  private async loadCompletionJob(
    queryRunner: QueryRunner,
    jobHistoryId: string,
  ): Promise<Job | null> {
    return queryRunner.manager
      .createQueryBuilder(Job, 'job')
      .leftJoinAndSelect('job.asset', 'asset')
      .leftJoinAndSelect('asset.target', 'target')
      .leftJoinAndSelect('job.jobHistory', 'jobHistory')
      .leftJoinAndSelect('jobHistory.workflow', 'workflow')
      .where('job.jobHistoryId = :id', { id: jobHistoryId })
      .orderBy('job.createdAt', 'DESC')
      .getOne();
  }
}
