import { BullMQName } from '@/common/enums/enum';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import { ExplorationService } from '../application/exploration.service';
import {
  EXPLORATION_EVENTS,
  type ExplorationEventPayload,
} from '../application/exploration.events';

/** Quiet time after the last graph change before the planner wakes */
export const PLANNER_DEBOUNCE_MS = 3_000;

/** Payload of a wake job: ids only, everything else is read when it runs */
export interface PlannerWakeJob {
  taskId: string;
  workspaceId: string;
}

const dedupId = (taskId: string): string => `planner:${taskId}`;

/**
 * Producer of the planner queue. Every accepted graph write wakes the task's
 * planner, debounced: BullMQ keeps one delayed job per task and each new
 * change pushes it back, so a burst of facts costs one planner round.
 */
@Injectable()
export class PlannerWakeScheduler {
  private readonly logger = new Logger(PlannerWakeScheduler.name);

  constructor(
    @InjectQueue(BullMQName.AGENT_EXPLORATION_PLANNER)
    private readonly queue: Queue<PlannerWakeJob>,
    private readonly exploration: ExplorationService,
  ) {}

  @OnEvent(EXPLORATION_EVENTS.ExplorationGraphChanged, { promisify: true })
  async onGraphChanged(event: ExplorationEventPayload): Promise<void> {
    await this.wake(event.taskId, event.workspaceId);
  }

  /** The goal alone is the first thing to plan from; a start is not a graph change */
  @OnEvent(EXPLORATION_EVENTS.ExplorationStarted, { promisify: true })
  async onStarted(event: ExplorationEventPayload): Promise<void> {
    await this.wake(event.taskId, event.workspaceId);
  }

  /** An ended task needs no planner: its pending wake goes with it */
  @OnEvent(EXPLORATION_EVENTS.ExplorationEnded, { promisify: true })
  async onEnded(event: ExplorationEventPayload): Promise<void> {
    try {
      const jobId = await this.queue.getDeduplicationJobId(dedupId(event.taskId));
      if (jobId) await this.queue.remove(jobId);
      await this.queue.removeDeduplicationKey(dedupId(event.taskId));
    } catch (error) {
      this.logger.warn(`Could not drop the planner wake of ${event.taskId}: ${String(error)}`);
    }
  }

  /**
   * Schedules a planner round. A task that is not running never gets one (a
   * hint after the end changes nothing). Never throws: the write that raised
   * the event is already committed, and the boot sweep wakes a missed task.
   */
  async wake(
    taskId: string,
    workspaceId: string,
    delayMs: number = PLANNER_DEBOUNCE_MS,
  ): Promise<void> {
    try {
      if (!(await this.exploration.isRunning(taskId))) return;
      await this.queue.add(
        'wake',
        { taskId, workspaceId },
        {
          delay: delayMs,
          deduplication: {
            id: dedupId(taskId),
            ttl: PLANNER_DEBOUNCE_MS,
            extend: true,
            replace: true,
          },
        },
      );
    } catch (error) {
      this.logger.warn(`Could not wake the planner of ${taskId}: ${String(error)}`);
    }
  }

  /**
   * A round that lost the lease asks for another one. Called from the running
   * job, whose own dedup key may still be set: a job that is no longer delayed
   * is not replaced, so the key is freed first or the new wake would be dropped.
   */
  async rewake(
    taskId: string,
    workspaceId: string,
    delayMs: number = PLANNER_DEBOUNCE_MS,
  ): Promise<void> {
    try {
      await this.queue.removeDeduplicationKey(dedupId(taskId));
    } catch (error) {
      this.logger.warn(`Could not free the planner wake key of ${taskId}: ${String(error)}`);
    }
    await this.wake(taskId, workspaceId, delayMs);
  }
}
