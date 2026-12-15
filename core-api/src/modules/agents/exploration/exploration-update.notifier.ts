import { AuditActorType, AuditOutcome } from '@/common/enums/enum';
import {
  EXPLORATION_EVENTS,
  type ExplorationEventPayload,
} from '@/modules/agent-exploration/application/exploration.events';
import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { EVENT_CATALOG } from '@/modules/event-bridge/contracts/event-catalog';
import { EventBridgeService } from '@/modules/event-bridge/publishing/event-bridge.service';
import { RedisService } from '@/services/redis/redis.service';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { publishStreamPart } from './exploration-stream';

/** A burst of graph changes tells the console once */
export const UPDATE_THROTTLE_MS = 1_000;

/**
 * Pointers for the console, never payloads: the open chat stream gets a
 * transient `data-exploration-updated` part, and the conversation owner (only)
 * gets `agent.exploration.updated` for when no stream is open. The console
 * refetches the snapshot through the routes, which check ownership.
 */
@Injectable()
export class ExplorationUpdateNotifier implements OnModuleDestroy {
  private readonly logger = new Logger(ExplorationUpdateNotifier.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly exploration: ExplorationService,
    private readonly redis: RedisService,
    private readonly eventBridge: EventBridgeService,
  ) {}

  onModuleDestroy(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  @OnEvent(EXPLORATION_EVENTS.ExplorationStarted)
  @OnEvent(EXPLORATION_EVENTS.ExplorationGraphChanged)
  @OnEvent(EXPLORATION_EVENTS.ExplorationEnded)
  onChange(event: ExplorationEventPayload): void {
    const ended = event.type === 'ExplorationEnded';
    const pending = this.timers.get(event.taskId);
    if (pending && !ended) return;
    if (pending) clearTimeout(pending);
    const timer = setTimeout(
      () => {
        this.timers.delete(event.taskId);
        void this.notify(event);
      },
      ended ? 0 : UPDATE_THROTTLE_MS,
    );
    timer.unref();
    this.timers.set(event.taskId, timer);
  }

  private async notify(event: ExplorationEventPayload): Promise<void> {
    try {
      const task = await this.exploration.getTask(event.workspaceId, event.taskId);
      await publishStreamPart(this.redis, task.conversationId, {
        type: 'data-exploration-updated',
        data: { taskId: task.id, status: task.status, graphVersion: task.graphVersion },
      });
      await this.eventBridge.publishSafely(EVENT_CATALOG.agent.exploration.updated, {
        workspaceId: task.workspaceId,
        outcome: AuditOutcome.Success,
        // createdBy is the member who started the exploration, not an agent
        actor: { type: AuditActorType.User, id: task.createdBy },
        resourceType: 'conversation',
        resourceId: task.conversationId,
        metadata: { status: task.status },
      });
    } catch (error) {
      this.logger.warn(`Could not announce the update of ${event.taskId}: ${String(error)}`);
    }
  }
}
