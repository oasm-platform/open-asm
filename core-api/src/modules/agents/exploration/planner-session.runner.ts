import { NotFoundError } from '@/common/errors/domain.errors';
import { PromptRegistry } from '@/common/utils/prompt-registry.util';
import { ExplorationService, type TaskView } from '@/modules/agent-exploration/application/exploration.service';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { streamText } from 'ai';
import * as path from 'node:path';
import { Repository } from 'typeorm';
import { AgentTool } from '../agents.tools';
import type { SendMessageDto } from '../dto/message.dto';
import { AgentConversation } from '../entities/agent-conversation.entity';
import { LlmConfigResolver } from '../llm-config.resolver';
import { stepLimit } from '../shared/step-limit';
import { addSteps, emptyStats } from '../shared/turn-stats';
import { renderPlannerInput } from './exploration-planner.input';
import type { PlannerSession } from './planner-session';

/** Tool steps of one planner round: it reads, dispatches a few intents and stops */
export const PLANNER_MAX_STEPS = 16;

export interface PlannerRunInput {
  task: TaskView;
  session: PlannerSession;
  wrapUp: boolean;
  signal: AbortSignal;
}

/**
 * One planner round: a fresh one-shot `streamText` (never `generateText`, see
 * the agents module gotchas) with the planner's tools, no history and no
 * approval flow. The model is the conversation's own (decision D2).
 */
@Injectable()
export class PlannerSessionRunner {
  private readonly prompts = PromptRegistry.forDirectory(path.join(__dirname, '..', 'prompts'));

  constructor(
    @InjectRepository(AgentConversation)
    private readonly conversations: Repository<AgentConversation>,
    private readonly llm: LlmConfigResolver,
    private readonly agentTool: AgentTool,
    private readonly exploration: ExplorationService,
  ) {}

  /** Tokens and steps the round used */
  async run(input: PlannerRunInput): Promise<{ tokens: number; turns: number }> {
    const { task, session, wrapUp, signal } = input;
    const conversation = await this.conversations.findOne({ where: { id: task.conversationId } });
    if (!conversation) throw new NotFoundError('Conversation not found');

    const config = await this.llm.resolveLLMConfigWithOverrides(
      conversation,
      {} as SendMessageDto,
      task.workspaceId,
      task.createdBy,
    );
    const model = await this.llm.createLanguageModel(config, task.workspaceId);
    const tools = this.agentTool.getPlannerTools(
      {
        workspaceId: task.workspaceId,
        userId: task.createdBy,
        conversationId: conversation.id,
        projectId: conversation.projectId,
      },
      { role: 'planner', taskId: task.id, session },
    );
    const overview = await this.exploration.overview(task.workspaceId, task.id);

    const result = streamText({
      model,
      system: this.prompts.render('EXPLORATION_PLANNER.md', {
        MAX_WORKERS: task.maxWorkers,
        WRAP_UP: wrapUp,
      }),
      messages: [{ role: 'user', content: renderPlannerInput({ task, overview, wrapUp }) }],
      tools,
      ...stepLimit(PLANNER_MAX_STEPS),
      ...(config.maxOutputTokens ? { maxOutputTokens: config.maxOutputTokens } : {}),
      maxRetries: 2,
      abortSignal: signal,
    });

    const steps = await result.steps;
    // An abort after the first step resolves with the partial run instead of rejecting
    signal.throwIfAborted();
    await result.text;
    const stats = addSteps(emptyStats(), steps);
    return { tokens: stats.inputTokens + stats.outputTokens, turns: stats.steps };
  }
}
