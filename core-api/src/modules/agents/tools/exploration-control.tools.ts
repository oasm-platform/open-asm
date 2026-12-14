import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { AgentConversation } from '../entities/agent-conversation.entity';
import { AgentFunction } from './agent-function';
import { errorMessage } from './helpers';
import type { AgentFunctionBuildContext, AgentFunctionContext } from './types';

/** Only in a chat turn of a workspace that switched the engine on */
const engineEnabled = (ctx: AgentFunctionBuildContext): boolean =>
  ctx.exploration?.role === 'chat' && ctx.exploration.enabled;

const startInput = z.object({
  goal: z
    .string()
    .trim()
    .min(5)
    .max(500)
    .optional()
    .describe("What the exploration must establish. Defaults to the conversation's goal."),
  assetIds: z
    .array(z.string().uuid())
    .max(500)
    .optional()
    .describe('Freeze the scope to these assets (ids from query_attack_surface). Without it the whole workspace is in scope; the guard still checks every worker command against the targets and project scope.'),
});

/** Starts the planner and workers for this conversation (Agent mode, workspace flag) */
@Injectable()
export class ExplorationControlTools {
  constructor(
    readonly exploration: ExplorationService,
    // Named like the other tool classes' services so the spec helpers can mock it
    @InjectRepository(AgentConversation)
    readonly conversationRepository: Repository<AgentConversation>,
  ) {}

  @AgentFunction({
    name: 'start_exploration',
    description:
      'Hand a goal to the exploration engine: a planner decides the directions, background workers explore them in parallel, and the run ends when the goal is proven, no direction is left, or the budget is spent. Use it for an open-ended goal that needs many parallel lines of work; for a bounded task dispatch a subagent. One exploration runs per conversation. Returns at once; progress shows in the Exploration panel.',
    inputSchema: startInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: engineEnabled,
  })
  async startExploration(input: z.infer<typeof startInput>, ctx: AgentFunctionContext) {
    try {
      const goal = input.goal ?? (await this.conversationGoal(ctx.conversationId));
      if (!goal) {
        return { error: 'No goal: state one in the call, or set the conversation goal first.' };
      }
      const started = await this.exploration.start({
        workspaceId: ctx.workspaceId,
        conversationId: ctx.conversationId ?? '',
        createdBy: ctx.userId ?? '',
        goal,
        scopeAssetIds: input.assetIds,
      });
      return {
        taskId: started.taskId,
        scopeSize: started.scopeSize,
        note: 'The planner wakes in a few seconds. Workers run in the background; their results are not handed back into this chat, see the Exploration panel.',
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  private async conversationGoal(conversationId: string | undefined): Promise<string | undefined> {
    if (!conversationId) return undefined;
    const conversation = await this.conversationRepository.findOne({
      where: { id: conversationId },
      select: ['id', 'metadata'],
    });
    const goal = conversation?.metadata?.goal;
    return typeof goal === 'string' && goal.trim() ? goal : undefined;
  }
}
