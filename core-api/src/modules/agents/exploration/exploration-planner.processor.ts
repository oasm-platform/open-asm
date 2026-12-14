import { BullMQName } from '@/common/enums/enum';
import { isNotFound } from '@/common/errors/error-checks';
import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import type { PlannerWakeJob } from '@/modules/agent-exploration/infrastructure/planner-wake.scheduler';
import { PlannerWakeScheduler } from '@/modules/agent-exploration/infrastructure/planner-wake.scheduler';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { budgetPhase } from './planner-budget';
import { newPlannerSession } from './planner-session';
import { PlannerSessionRunner } from './planner-session.runner';
import { ExplorationTaskFinisher } from './task-finisher';

/** Longest a planner round may hold the task's lease; the model call is cut shorter */
export const PLANNER_LEASE_MS = 10 * 60_000;
/** How long a wake that lost the lease waits before asking again */
export const PLANNER_LEASE_MISS_DELAY_MS = 20_000;
export const PLANNER_ROUND_TIMEOUT_MS = 8 * 60_000;
/** Failed rounds in a row after which the task fails */
export const MAX_PLANNER_FAILURES = 3;

export type PlannerOutcome =
  /** Another round holds the lease; this wake was re-queued */
  | 'lease_missed'
  /** The task ended or is gone */
  | 'ended'
  /** Nothing changed since the last round: no model call */
  | 'idle'
  | 'planned'
  | 'exhausted'
  | 'budget_exhausted'
  | 'failed_round'
  | 'failed';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Wakes of the planner queue. One round per task at a time (a Redis lease, not
 * a queue concurrency, so it holds across instances): a wake that loses the
 * lease asks for another one instead of waiting. A round whose graph version
 * is the one already planned never reaches the model.
 */
@Processor(BullMQName.AGENT_EXPLORATION_PLANNER)
export class ExplorationPlannerProcessor extends WorkerHost {
  private readonly logger = new Logger(ExplorationPlannerProcessor.name);

  constructor(
    private readonly exploration: ExplorationService,
    private readonly locks: RedisLockService,
    private readonly scheduler: PlannerWakeScheduler,
    private readonly finisher: ExplorationTaskFinisher,
    private readonly runner: PlannerSessionRunner,
  ) {
    super();
  }

  async process(job: Job<PlannerWakeJob>): Promise<PlannerOutcome> {
    const { taskId, workspaceId } = job.data;
    let outcome: PlannerOutcome | null;
    try {
      outcome = await this.locks.withLock(
        `agents:exploration:planner:${taskId}`,
        PLANNER_LEASE_MS,
        () => this.round(workspaceId, taskId),
      );
    } catch (error) {
      // Nothing else wakes a task whose round died after the model call, so a
      // failed job must ask for the next round itself
      this.logger.warn(`Planner round of ${taskId} broke: ${errorMessage(error)}`);
      await this.scheduler.rewake(taskId, workspaceId);
      return 'failed_round';
    }
    if (outcome === null) {
      // A round holds the lease for minutes: retrying at the debounce rate would
      // queue a no-op job every few seconds
      await this.scheduler.rewake(taskId, workspaceId, PLANNER_LEASE_MISS_DELAY_MS);
      return 'lease_missed';
    }
    return outcome;
  }

  private async round(workspaceId: string, taskId: string): Promise<PlannerOutcome> {
    let task;
    try {
      task = await this.exploration.getTask(workspaceId, taskId);
    } catch (error) {
      if (isNotFound(error)) return 'ended';
      throw error;
    }
    if (task.status !== 'running') return 'ended';

    const rounds = task.usage.plannerRounds ?? 0;
    // The first round has no graph change behind it: the goal is what it plans from
    if (rounds > 0 && task.graphVersion === task.lastPlannedVersion) return 'idle';

    const finished = { workspaceId, taskId, conversationId: task.conversationId };
    const phase = budgetPhase(task);
    if (phase === 'over') {
      await this.finisher.finish(finished, 'budget_exhausted', 'The task budget is spent');
      return 'budget_exhausted';
    }

    const session = newPlannerSession(taskId, workspaceId, phase === 'wrap_up');
    let spent: { tokens: number; turns: number };
    try {
      spent = await this.runner.run({
        task,
        session,
        wrapUp: session.wrapUp,
        signal: AbortSignal.timeout(PLANNER_ROUND_TIMEOUT_MS),
      });
    } catch (error) {
      return this.failedRound(task, finished, error);
    }

    await this.exploration.recordUsage(workspaceId, taskId, {
      tokens: spent.tokens,
      turns: spent.turns,
      plannerRounds: 1,
    });
    if ((task.usage.plannerFailures ?? 0) > 0) await this.exploration.clearPlannerFailures(workspaceId, taskId);
    // What the planner wrote itself is not news to it: only other writers wake the next round
    const plannedVersion = task.graphVersion + session.ownBumps;
    await this.exploration.markPlanned(workspaceId, taskId, plannedVersion);

    if (session.proven) return 'planned';
    if (session.wrapUp) {
      await this.finisher.finish(finished, 'budget_exhausted', 'The task budget is spent');
      return 'budget_exhausted';
    }
    // A worker that settled during the round wrote results the model has not
    // seen: the wake it raised plans from them, so the task is not done yet
    const current = await this.exploration.getTask(workspaceId, taskId);
    if (current.graphVersion > plannedVersion) return 'planned';
    if (session.dispatched === 0 && (await this.nothingLeftToDo(workspaceId, taskId))) {
      await this.finisher.finish(finished, 'exhausted', 'No direction is left to explore');
      return 'exhausted';
    }
    return 'planned';
  }

  /** No open intent, no worker running: a round that adds nothing ends the task */
  private async nothingLeftToDo(workspaceId: string, taskId: string): Promise<boolean> {
    const { counts } = await this.exploration.overview(workspaceId, taskId);
    return counts.intents.open === 0 && counts.intents.claimed === 0;
  }

  private async failedRound(
    task: { conversationId: string; usage: { plannerFailures?: number } },
    finished: { workspaceId: string; taskId: string; conversationId: string },
    error: unknown,
  ): Promise<PlannerOutcome> {
    const message = errorMessage(error);
    this.logger.warn(`Planner round of ${finished.taskId} failed: ${message}`);
    await this.exploration.recordUsage(finished.workspaceId, finished.taskId, { plannerFailures: 1 });
    if ((task.usage.plannerFailures ?? 0) + 1 >= MAX_PLANNER_FAILURES) {
      await this.finisher.finish(finished, 'failed', `The planner failed ${MAX_PLANNER_FAILURES} times: ${message}`.slice(0, 900));
      return 'failed';
    }
    await this.scheduler.rewake(finished.taskId, finished.workspaceId);
    return 'failed_round';
  }
}
