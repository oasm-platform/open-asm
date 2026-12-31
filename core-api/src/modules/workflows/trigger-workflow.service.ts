import { JobRunType } from '@/common/enums/enum';
import { WorkflowRunnerService } from '@/modules/jobs-registry/workflow-runner.service';
import { Target } from '@/modules/targets/entities/target.entity';
import { isWorkspaceBanned } from '@/modules/workspaces/workspace-ban';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { Workflow } from './entities/workflow.entity';
import { jobEntries } from './workflow-graph';

export interface TriggerWorkflowResult {
  workflowId: string;
  success: boolean;
  error?: string;
}

/** Optional third argument of a target event (e.g. `target.domain.re-scan`). */
export interface TriggerOptions {
  jobRunType?: JobRunType;
  /** Narrow the run to these assets (used by known-host import resolution). */
  assetIds?: string[];
}

@Injectable()
export class TriggerWorkflowService implements OnModuleInit {
  private readonly logger = new Logger(TriggerWorkflowService.name);
  constructor(
    private workflowRunnerService: WorkflowRunnerService,
    private dataSource: DataSource,
    private eventEmitter: EventEmitter2,
  ) {}

  onModuleInit() {
    // Listen all events with wildcard. Fire-and-forget: trigger() already
    // captures its result ({ success, error }) and warn-logs failures, so
    // the handler itself only guards against unexpected rejections.
    this.eventEmitter.onAny(
      (event: string | string[], payload: Target, options?: TriggerOptions) => {
        // Emitted as a dotted string; an emitter may also pass the segments
        const name = Array.isArray(event) ? event.join('.') : event;
        // Every event lands here, so the third argument is not trusted to be
        // a TriggerOptions: anything but SCHEDULED is a manual run.
        const jobRunType =
          options?.jobRunType === JobRunType.SCHEDULED
            ? JobRunType.SCHEDULED
            : JobRunType.MANUAL;
        const assetIds = Array.isArray(options?.assetIds)
          ? options.assetIds.filter(
              (id): id is string => typeof id === 'string' && id.length > 0,
            )
          : undefined;
        void this.trigger(name, payload, jobRunType, assetIds).catch((error) => {
          Logger.error('Error in onModuleInit:', error);
        });
      },
    );
  }

  /**
   * Triggers the workflow matching an event for a target.
   *
   * The run itself (which steps start now, which wait on `needs`, which are
   * skipped because the workspace has assets discovery disabled) is the
   * workflow engine's decision — this method only resolves the workflow and
   * hands the run over to it.
   *
   * Returns { success, error } instead of swallowing failures — callers
   * (scheduler, webhook) persist the result to the job log.
   */
  async trigger(
    event: string,
    payload: Target,
    jobRunType: JobRunType = JobRunType.MANUAL,
    assetIds?: string[],
  ): Promise<TriggerWorkflowResult> {
    const workflow = await this.getWorkflowByEvent(event, payload);
    if (!workflow) {
      return { workflowId: '', success: true };
    }

    if (isWorkspaceBanned(workflow.workspace)) {
      // Not a failure: a banned workspace runs nothing, and scheduled ticks
      // would otherwise log a failed trigger every time.
      this.logger.log(
        `Skipped event "${event}": workspace ${workflow.workspace.id} is banned`,
      );
      return { workflowId: workflow.id, success: true };
    }

    const jobs = jobEntries(workflow.content.jobs);
    const firstProfileId = jobs[0]?.[1]?.configProfileId ?? 'none';

    try {
      if (jobs.length === 0) {
        const error = 'Workflow does not have any jobs defined.';
        this.logger.warn(
          `Trigger failed for workflow ${workflow.id}: ${error}`,
        );
        return { workflowId: workflow.id, success: false, error };
      }

      // A schedule tick must not stack a run on one nobody finished (#936):
      // with no worker claiming its jobs, every tick used to add a full run.
      if (jobRunType === JobRunType.SCHEDULED) {
        const unfinishedRunId =
          await this.workflowRunnerService.findUnfinishedRun({
            workflowId: workflow.id,
            targetId: payload.id,
          });
        if (unfinishedRunId) {
          this.logger.warn(
            `Skipped scheduled run of workflow ${workflow.id} for target ${payload.id}: run ${unfinishedRunId} is still unfinished`,
          );
          return { workflowId: workflow.id, success: true };
        }
      }

      const { jobHistory } = await this.workflowRunnerService.startRun({
        workflow,
        workspaceId: workflow.workspace.id,
        jobName: `${workflow.name} - ${payload.value}`,
        jobRunType,
        targetIds: [payload.id],
        ...(assetIds && assetIds.length > 0 ? { assetIds } : {}),
      });

      if (!jobHistory) {
        // Every step was filtered out (assets discovery off and nothing but
        // subdomain steps left) or the workflow had no runnable steps.
        this.logger.warn(
          `Workflow ${workflow.id} produced no runnable steps for event "${event}"; nothing was started.`,
        );
      }

      return { workflowId: workflow.id, success: true };
    } catch (error) {
      // Fail-fast surface: include profileId when present so the job-log UI
      // and server logs identify the orphan reference.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Trigger failed for workflow ${workflow.id} (profileId=${firstProfileId}): ${message}`,
      );
      return { workflowId: workflow.id, success: false, error: message };
    }
  }

  /**
   * Get workflow by event
   * @param event Event name
   * @returns Workflow object
   */
  private async getWorkflowByEvent(event: string, payload: Target) {
    // Every in-process event lands here; only target events carry the Target
    // row (loaded from the database, so with its workspaceId).
    const workspaceId = (payload as Partial<Target> | undefined)?.workspaceId;
    if (!workspaceId) return null;
    const dotIndex = event.indexOf('.');
    const target = event.substring(0, dotIndex);
    const action = event.substring(dotIndex + 1);
    return this.dataSource
      .getRepository(Workflow)
      .createQueryBuilder('workflow')
      .leftJoinAndSelect('workflow.workspace', 'workspace')
      .where("workflow.content -> 'on' -> :target ? :action", {
        target,
        action,
      })
      .andWhere('workspace.id = :workspaceId', { workspaceId })
      // A project's workflows run on its assets, by its own triggers.
      .andWhere("workflow.filePath NOT LIKE 'project-%'")
      .andWhere("workflow.filePath NOT LIKE 'group-%'")
      .getOne();
  }
}
