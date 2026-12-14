import { isNotFound } from '@/common/errors/error-checks';
import {
  EXPLORATION_EVENTS,
  type ExplorationEventPayload,
} from '@/modules/agent-exploration/application/exploration.events';
import {
  ExplorationService,
  type IntentDetail,
} from '@/modules/agent-exploration/application/exploration.service';
import { PlannerWakeScheduler } from '@/modules/agent-exploration/infrastructure/planner-wake.scheduler';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { AgentsSubagentsService, SUBAGENT_JOB_TIMEOUT_MS } from '../agents.subagents';
import type { AgentSubagent } from '../entities/agent-subagent.entity';
import { SubagentStatus } from '../enums/agent.enums';
import type { SubagentBrief } from '../shared/conversation-metadata';
import { SUBAGENT_ENDED_EVENT, type SubagentEndedEvent } from './subagent-events';

/** Claims an intent may use up before it fails instead of going back to the frontier */
export const MAX_INTENT_ATTEMPTS = 2;
/** Past the longest worker run: a claim older than this has no live worker */
export const INTENT_STALE_CLAIM_MS = SUBAGENT_JOB_TIMEOUT_MS + 5 * 60_000;
/** A claim without a worker row this old lost it between the claim and the enqueue */
const UNSERVED_CLAIM_MS = 2 * 60_000;
const SWEEP_INTERVAL_MS = 15_000;
const DISPATCH_LEASE_MS = 60_000;
const SETTLE_LEASE_MS = 30_000;
const RESULT_FACT_CHARS = 3_000;
const SETTLED_MARK_TTL_MS = 60 * 60_000;
const SWEEP_CLAIM_BATCH = 200;
const DEFAULT_EXPECTED_OUTPUT = 'The facts you established and the evidence behind them, and what is still open.';

const ENDED = [SubagentStatus.COMPLETED, SubagentStatus.FAILED, SubagentStatus.CANCELLED];

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

const strs = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : undefined;

/** The worker's brief: the intent the planner wrote, plus where its assets are */
function briefOf(intent: IntentDetail): SubagentBrief {
  const mustDo = strs(intent.data.mustDo);
  const mustNot = strs(intent.data.mustNot);
  return {
    objective: [
      intent.title,
      intent.summary,
      'Start with get_intent_assets: it lists the assets this intent is anchored to. Record what you establish with record_fact.',
    ]
      .filter(Boolean)
      .join('\n\n'),
    expectedOutput: str(intent.data.expectedOutput) ?? DEFAULT_EXPECTED_OUTPUT,
    context: str(intent.data.context),
    ...(mustDo?.length ? { mustDo } : {}),
    ...(mustNot?.length ? { mustNot } : {}),
  };
}

interface IntentRef {
  workspaceId: string;
  taskId: string;
  intentId: string;
}

/**
 * Turns the frontier into workers. A pass claims open intents one at a time
 * (compare-and-set in the database, so any instance may run it), up to the
 * task's `maxWorkers`, and queues each as a subagent run. A worker's end
 * (event, with a sweep behind it for runs that died or were cancelled)
 * ends its intent and wakes the planner.
 */
@Injectable()
export class IntentWorkerDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IntentWorkerDispatcher.name);
  private readonly instanceId = randomUUID();
  /** Tasks with a pass in progress on this instance; true = another change arrived meanwhile */
  private readonly passes = new Map<string, boolean>();
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly exploration: ExplorationService,
    private readonly subagents: AgentsSubagentsService,
    private readonly scheduler: PlannerWakeScheduler,
    private readonly locks: RedisLockService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.bootSweep();
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((error) => this.logger.error('Exploration sweep failed', error));
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  /** After a deploy or a crash: every running task gets one planner wake, so none stays silent */
  async bootSweep(): Promise<void> {
    try {
      for (const { taskId, workspaceId } of await this.exploration.listRunningTasks()) {
        await this.scheduler.wake(taskId, workspaceId);
      }
    } catch (error) {
      this.logger.warn(`Boot sweep of running explorations failed: ${String(error)}`);
    }
  }

  @OnEvent(EXPLORATION_EVENTS.ExplorationGraphChanged, { promisify: true })
  async onGraphChanged(event: ExplorationEventPayload): Promise<void> {
    await this.requestPass(event.workspaceId, event.taskId);
  }

  @OnEvent(SUBAGENT_ENDED_EVENT, { promisify: true })
  async onSubagentEnded(event: SubagentEndedEvent): Promise<void> {
    try {
      const row = await this.subagents.getOne(event.conversationId, event.subagentId);
      if (row) await this.settle(event, row);
    } catch (error) {
      this.logger.warn(`Could not settle intent ${event.intentId}: ${String(error)}`);
    }
  }

  /**
   * One pass per task at a time on this instance, and a change that arrives
   * during a pass makes it run once more: the claim of one intent is itself a
   * graph change.
   */
  private async requestPass(workspaceId: string, taskId: string): Promise<void> {
    if (this.passes.has(taskId)) {
      this.passes.set(taskId, true);
      return;
    }
    this.passes.set(taskId, false);
    try {
      do {
        this.passes.set(taskId, false);
        await this.dispatchOpenIntents(workspaceId, taskId);
      } while (this.passes.get(taskId));
    } catch (error) {
      this.logger.warn(`Dispatch pass of ${taskId} failed: ${String(error)}`);
    } finally {
      this.passes.delete(taskId);
    }
  }

  /** Claims open intents into the free worker slots of the task and queues a worker for each */
  async dispatchOpenIntents(workspaceId: string, taskId: string): Promise<void> {
    await this.locks.withLock(`agents:exploration:dispatch:${taskId}`, DISPATCH_LEASE_MS, async () => {
      const task = await this.exploration.getTask(workspaceId, taskId);
      if (task.status !== 'running') return true;
      const [claimed, open] = await Promise.all([
        this.exploration.listIntents(workspaceId, taskId, { status: 'claimed' }),
        this.exploration.listIntents(workspaceId, taskId, { status: 'open' }),
      ]);
      const free = Math.max(0, task.maxWorkers - claimed.length);
      for (const intent of open.slice(0, free)) {
        await this.claimAndEnqueue(task, intent);
      }
      return true;
    });
  }

  private async claimAndEnqueue(
    task: { id: string; workspaceId: string; conversationId: string; createdBy: string; budget: { intentTurns: number; intentTokens: number } },
    intent: { id: string; version: number },
  ): Promise<void> {
    const ref: IntentRef = { workspaceId: task.workspaceId, taskId: task.id, intentId: intent.id };
    const claimed = await this.exploration.claimIntent({
      workspaceId: task.workspaceId,
      taskId: task.id,
      intentId: intent.id,
      expectedVersion: intent.version,
      claimedBy: this.instanceId,
    });
    // Another instance won the claim, or the task ended
    if (!claimed) return;
    let queued: string | undefined;
    try {
      const detail = await this.exploration.getIntent(task.workspaceId, task.id, intent.id);
      const worker = await this.subagents.enqueueForIntent(
        { conversationId: task.conversationId, workspaceId: task.workspaceId, userId: task.createdBy },
        { taskId: task.id, intentId: intent.id, brief: briefOf(detail), maxSteps: task.budget.intentTurns, tokenBudget: task.budget.intentTokens },
      );
      queued = worker.id;
      await this.exploration.attachSubagent({ ...ref, subagentId: worker.id });
    } catch (error) {
      this.logger.warn(`No worker for intent ${intent.id}: ${String(error)}`);
      // A worker that was queued but not linked would run next to the one the
      // reopened intent gets
      if (queued) {
        await this.subagents
          .cancelOne(task.conversationId, queued)
          .catch((cancelError) =>
            this.logger.warn(`Could not cancel worker ${queued}: ${String(cancelError)}`),
          );
      }
      // The claim must not strand the intent
      await this.exploration
        .releaseClaim({ ...ref, outcome: claimed.attempts >= MAX_INTENT_ATTEMPTS ? 'failed' : 'open' })
        .catch((releaseError) =>
          this.logger.warn(`Could not release the claim of ${intent.id}: ${String(releaseError)}`),
        );
    }
  }

  /**
   * A worker run ended: its result becomes a fact, its tokens count against
   * the task, and the intent ends (done, failed or cancelled), which wakes the
   * planner. Run twice for the same worker (event and sweep), the second one finds the intent
   * already ended and does nothing.
   */
  async settle(ref: IntentRef, row: AgentSubagent): Promise<void> {
    await this.locks.withLock(`agents:exploration:settle:${ref.intentId}`, SETTLE_LEASE_MS, async () => {
      let intent: IntentDetail;
      try {
        intent = await this.exploration.getIntent(ref.workspaceId, ref.taskId, ref.intentId);
      } catch (error) {
        if (isNotFound(error)) return true;
        throw error;
      }
      if (intent.status !== 'claimed') return true;
      // An older run of an intent that was reopened and claimed again: only
      // the worker the claim is linked to may end it
      if (intent.subagentId !== row.id) return true;

      // Usage and the result are written once per worker: when endIntent fails
      // the sweep settles again, and must not count them a second time
      const settledKey = `agents:exploration:settled:${ref.intentId}:${row.id}`;
      if (await this.locks.isWithoutLock(settledKey)) {
        const stats = row.metadata?.stats;
        const tokens = (stats?.inputTokens ?? 0) + (stats?.outputTokens ?? 0);
        if (tokens > 0 || (stats?.steps ?? 0) > 0) {
          await this.exploration.recordUsage(ref.workspaceId, ref.taskId, { tokens, turns: stats?.steps ?? 0 });
        }
        if (row.status !== SubagentStatus.CANCELLED) {
          await this.recordOutcome(ref, intent, row);
        }
        // Marked only once both are written: a failure before this leaves the
        // next settle to write them, a failure after (endIntent) cannot repeat them
        await this.locks.lockWithTimeOut(settledKey, SETTLED_MARK_TTL_MS);
      }
      await this.exploration.endIntent({
        ...ref,
        status:
          row.status === SubagentStatus.COMPLETED
            ? 'done'
            : row.status === SubagentStatus.CANCELLED
              ? 'cancelled'
              : 'failed',
      });
      return true;
    });
  }

  /** What the planner reads of a finished worker: the hand-back, or why it failed */
  private async recordOutcome(ref: IntentRef, intent: IntentDetail, row: AgentSubagent): Promise<void> {
    const completed = row.status === SubagentStatus.COMPLETED;
    const text = completed ? (row.result ?? '') : `The worker failed: ${row.error ?? 'unknown error'}`;
    if (!text.trim()) return;
    try {
      await this.exploration.addFact({
        ...ref,
        title: `${completed ? 'Result' : 'Failure'} of "${intent.title}"`.slice(0, 300),
        summary: text.slice(0, RESULT_FACT_CHARS),
      });
    } catch (error) {
      // The intent still ends: a full graph must not keep a worker's slot occupied
      this.logger.warn(`Result of intent ${ref.intentId} not recorded: ${String(error)}`);
    }
  }

  /**
   * The safety net behind the events: claims past any worker's lifetime
   * reopen, finished or cancelled workers settle their intents, a claim that
   * never got a worker is released, and open intents are dispatched.
   */
  async sweep(): Promise<void> {
    await this.locks.withLock('agents:exploration:sweep', SWEEP_INTERVAL_MS - 1_000, async () => {
      await this.exploration.requeueStaleIntents({
        claimedBefore: new Date(Date.now() - INTENT_STALE_CLAIM_MS),
        maxAttempts: MAX_INTENT_ATTEMPTS,
      });

      const claims = await this.exploration.listClaimedIntents(SWEEP_CLAIM_BATCH);
      const served = claims.filter((c) => c.subagentId);
      const rows = served.length > 0 ? await this.subagents.findByIds(served.map((c) => c.subagentId as string)) : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const claim of claims) {
        const ref: IntentRef = { workspaceId: claim.workspaceId, taskId: claim.taskId, intentId: claim.intentId };
        if (claim.subagentId) {
          const row = byId.get(claim.subagentId);
          if (row && ENDED.includes(row.status)) await this.settle(ref, row);
        } else if (Date.now() - claim.claimedAt.getTime() > UNSERVED_CLAIM_MS) {
          await this.exploration
            .releaseClaim({ ...ref, outcome: 'open' })
            .catch((error) => this.logger.warn(`Could not release ${claim.intentId}: ${String(error)}`));
        }
      }

      for (const { taskId, workspaceId } of await this.exploration.listRunningTasks()) {
        await this.dispatchOpenIntents(workspaceId, taskId).catch((error) =>
          this.logger.warn(`Dispatch pass of ${taskId} failed: ${String(error)}`),
        );
      }
      return true;
    });
  }
}
