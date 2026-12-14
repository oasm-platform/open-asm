import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  AddExplorationHintDto,
  ExplorationGraphPageDto,
  ExplorationSnapshotDto,
  GetExplorationGraphQueryDto,
  StartedExplorationDto,
  StartExplorationDto,
} from '../dto/exploration.dto';
import { AgentConversation } from '../entities/agent-conversation.entity';
import { OperatorQuestionsService } from '../run-control/operator-questions';
import { ExplorationTaskFinisher } from './task-finisher';

const HINT_TITLE_CHARS = 200;
const FRONTIER_LIMIT = 100;

/**
 * What the exploration routes do. Every operation first proves the caller owns
 * the conversation (same workspace, created by them); anyone else gets the
 * answer a missing conversation gets.
 */
@Injectable()
export class ExplorationApiService {
  constructor(
    @InjectRepository(AgentConversation)
    private readonly conversations: Repository<AgentConversation>,
    private readonly exploration: ExplorationService,
    private readonly finisher: ExplorationTaskFinisher,
    private readonly operatorQuestions: OperatorQuestionsService,
  ) {}

  async snapshot(workspaceId: string, userId: string, conversationId: string): Promise<ExplorationSnapshotDto> {
    await this.owned(workspaceId, userId, conversationId);
    const [enabled, latest, pendingQuestions] = await Promise.all([
      this.exploration.isEngineEnabled(workspaceId),
      this.exploration.taskOfConversation(workspaceId, conversationId),
      this.operatorQuestions.listPending(workspaceId, userId, conversationId),
    ]);
    if (!latest) return { enabled, task: null, pendingQuestions };
    const [task, overview, intents] = await Promise.all([
      this.exploration.getTask(workspaceId, latest.taskId),
      this.exploration.overview(workspaceId, latest.taskId),
      this.exploration.listIntents(workspaceId, latest.taskId, { limit: FRONTIER_LIMIT }),
    ]);
    return {
      enabled,
      pendingQuestions,
      task: {
        id: task.id,
        status: task.status,
        endReason: task.endReason,
        goal: task.goal,
        graphVersion: task.graphVersion,
        lastPlannedVersion: task.lastPlannedVersion,
        maxWorkers: task.maxWorkers,
        budget: task.budget,
        usage: task.usage,
        plannerTodos: task.plannerTodos,
        counts: overview.counts,
        coverage: overview.coverage,
        stagnation: overview.stagnation,
        intents,
      },
    };
  }

  async graph(
    workspaceId: string,
    userId: string,
    conversationId: string,
    query: GetExplorationGraphQueryDto,
  ): Promise<ExplorationGraphPageDto> {
    const { taskId } = await this.latestTask(workspaceId, userId, conversationId);
    return this.exploration.listGraph(workspaceId, taskId, { page: query.page, limit: query.limit });
  }

  async start(
    workspaceId: string,
    userId: string,
    conversationId: string,
    dto: StartExplorationDto,
  ): Promise<StartedExplorationDto> {
    const conversation = await this.owned(workspaceId, userId, conversationId);
    const goal = dto.goal ?? goalOf(conversation);
    if (!goal) throw new InvalidInputError('A goal is required');
    const started = await this.exploration.start({
      workspaceId,
      conversationId,
      createdBy: userId,
      goal,
      scopeAssetIds: dto.assetIds,
    });
    return { taskId: started.taskId, scopeSize: started.scopeSize };
  }

  async stop(workspaceId: string, userId: string, conversationId: string): Promise<{ message: string }> {
    await this.owned(workspaceId, userId, conversationId);
    if (!(await this.finisher.stopConversation(conversationId, 'Stopped by the user'))) {
      throw new NotFoundError('Exploration not found');
    }
    return { message: 'Exploration stopped' };
  }

  async addHint(
    workspaceId: string,
    userId: string,
    conversationId: string,
    dto: AddExplorationHintDto,
  ): Promise<{ message: string }> {
    const { taskId } = await this.latestTask(workspaceId, userId, conversationId);
    await this.exploration.addHint({
      workspaceId,
      taskId,
      title: dto.text.slice(0, HINT_TITLE_CHARS),
      summary: dto.text,
    });
    return { message: 'Hint added' };
  }

  async answerQuestion(id: string, workspaceId: string, userId: string, answer: string): Promise<{ message: string }> {
    await this.operatorQuestions.answer(id, workspaceId, userId, answer);
    return { message: 'Answer sent' };
  }

  private async owned(workspaceId: string, userId: string, conversationId: string): Promise<AgentConversation> {
    const conversation = await this.conversations.findOne({
      where: { id: conversationId, workspaceId, createdBy: userId },
      select: ['id', 'metadata'],
    });
    if (!conversation) throw new NotFoundError('Conversation not found');
    return conversation;
  }

  private async latestTask(workspaceId: string, userId: string, conversationId: string): Promise<{ taskId: string }> {
    await this.owned(workspaceId, userId, conversationId);
    const latest = await this.exploration.taskOfConversation(workspaceId, conversationId);
    if (!latest) throw new NotFoundError('Exploration not found');
    return latest;
  }
}

function goalOf(conversation: AgentConversation): string | undefined {
  const goal = conversation.metadata?.goal;
  return typeof goal === 'string' && goal.trim() ? goal.trim() : undefined;
}
