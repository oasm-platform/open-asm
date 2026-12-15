import type { TaskStatus } from '@/modules/agent-exploration/domain/node-kind';
import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { ConflictError } from '@/common/errors/domain.errors';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AgentSubagent } from '../entities/agent-subagent.entity';
import { SubagentStatus } from '../enums/agent.enums';
import { SUBAGENT_CANCEL_EVENT, type SubagentCancelEvent } from './subagent-events';

export interface FinishedTask {
  workspaceId: string;
  taskId: string;
  conversationId: string;
}

/**
 * Ends a task and stops the subagent runs it leaves behind: the graph ends
 * the task, this cancels the pending and running runs that were dispatched
 * for it (`metadata.taskId`).
 */
@Injectable()
export class ExplorationTaskFinisher {
  private readonly logger = new Logger(ExplorationTaskFinisher.name);

  constructor(
    private readonly exploration: ExplorationService,
    private readonly events: EventEmitter2,
    @InjectRepository(AgentSubagent)
    private readonly subagents: Repository<AgentSubagent>,
  ) {}

  async finish(
    task: FinishedTask,
    status: Exclude<TaskStatus, 'running'>,
    reason: string,
  ): Promise<void> {
    await this.exploration.end({
      workspaceId: task.workspaceId,
      taskId: task.taskId,
      status,
      reason,
    });
    await this.stopTaskRuns(task.conversationId, task.taskId);
  }

  /**
   * Ends the running exploration of a conversation as stopped (the user
   * stopped the conversation, or the exploration). False when there was none,
   * or it ended meanwhile.
   */
  async stopConversation(conversationId: string, reason: string): Promise<boolean> {
    const running = await this.exploration.runningTaskOfConversation(conversationId);
    if (!running) return false;
    try {
      await this.finish({ ...running, conversationId }, 'stopped', reason);
      return true;
    } catch (error) {
      if (error instanceof ConflictError) return false;
      throw error;
    }
  }

  /**
   * Stops the pending and running runs of a task that has ended (for a caller
   * that ended it through the service itself). Never throws: the task already
   * ended, and a stray run also stops at its next heartbeat.
   */
  async stopTaskRuns(conversationId: string, taskId: string): Promise<void> {
    try {
      const active = await this.subagents.find({
        where: { conversationId, status: In([SubagentStatus.PENDING, SubagentStatus.IN_PROGRESS]) },
        select: ['id', 'metadata'],
      });
      await this.stopWorkers(
        conversationId,
        active.filter((run) => run.metadata?.taskId === taskId).map((run) => run.id),
      );
    } catch (error) {
      this.logger.warn(`Could not stop the runs of task ${taskId}: ${String(error)}`);
    }
  }

  /** Never throws: the task already ended, and a stray worker also stops at its next heartbeat */
  async stopWorkers(conversationId: string, subagentIds: readonly string[]): Promise<void> {
    await Promise.all(
      subagentIds.map((id) =>
        this.events
          .emitAsync(SUBAGENT_CANCEL_EVENT, { conversationId, subagentId: id } satisfies SubagentCancelEvent)
          .catch((error) => this.logger.warn(`Could not stop subagent ${id}: ${String(error)}`)),
      ),
    );
  }
}
