import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { neutralizeTags } from '../agents.workflow';
import { ExplorationTaskFinisher } from '../exploration/task-finisher';
import { AgentFunction } from './agent-function';
import { errorMessage } from './helpers';
import type { AgentFunctionBuildContext, AgentFunctionContext } from './types';

/** Offered to a planner round only: the tools never reach chat, workers or MCP */
const plannerOnly = (ctx: AgentFunctionBuildContext): boolean => ctx.exploration?.role === 'planner';

const INTENT_STATUS = ['open', 'claimed', 'done', 'failed', 'cancelled'] as const;

const dispatchInput = z.object({
  title: z.string().trim().min(3).max(200).describe('Short name of the direction, e.g. "Probe the login form of app.example.com".'),
  objective: z
    .string()
    .trim()
    .min(10)
    .max(4_000)
    .describe('What the worker must find out. It sees nothing else of this conversation: name the exact asset and the question.'),
  expectedOutput: z.string().trim().max(2_000).optional().describe('What to hand back, and the evidence that ends the job.'),
  context: z.string().trim().max(4_000).optional().describe('What is known and what is missing.'),
  mustDo: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
  mustNot: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
  assetIds: z
    .array(z.string().uuid())
    .max(100)
    .optional()
    .describe('Assets this direction concerns (ids from query_attack_surface or the state). Ids outside the scope are dropped and reported.'),
  parentIds: z
    .array(z.string().uuid())
    .max(5)
    .optional()
    .describe('Facts or findings that led to this intent. Without a valid parent the goal stands in and the result says so.'),
});

const proveInput = z.object({
  findingIds: z
    .array(z.string().uuid())
    .min(1)
    .max(20)
    .describe('Ids of the finding nodes that prove the goal (from the overview).'),
  summary: z.string().trim().max(1_000).optional().describe('One or two sentences: what was proven and how.'),
});

const todosInput = z.object({
  todos: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        status: z.enum(['pending', 'in_progress', 'done', 'dropped']).default('pending'),
      }),
    )
    .max(30)
    .describe('The whole checklist: it replaces the previous one and is shown to you again next round.'),
});

/**
 * The planner's tools. The planner is the only creator of intents, so the
 * run supplies the task: nothing here takes a task id from the model.
 */
@Injectable()
export class ExplorationPlannerTools {
  constructor(
    readonly exploration: ExplorationService,
    readonly explorationFinisher: ExplorationTaskFinisher,
  ) {}

  @AgentFunction({
    name: 'get_exploration_overview',
    description:
      'The state of the exploration: goal, counts, coverage of the assets in scope, stagnant directions and the newest nodes of the graph (facts, findings, hints, intents) with their parents.',
    permissions: ['agent.read'],
    readOnly: true,
    modes: [AgentMode.AGENT],
    available: plannerOnly,
  })
  async getExplorationOverview(_input: Record<string, never>, ctx: AgentFunctionContext) {
    const taskId = this.taskOf(ctx);
    try {
      const overview = await this.exploration.overview(ctx.workspaceId, taskId);
      return {
        ...overview,
        goal: neutralizeTags(overview.goal),
        stagnation: overview.stagnation.map(neutralizeTags),
        nodes: overview.nodes.map((n) => ({
          ...n,
          title: neutralizeTags(n.title),
          summary: neutralizeTags(n.summary),
        })),
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'list_intents',
    description: 'The intents of the exploration with their status (open, claimed, done, failed, cancelled), oldest first.',
    inputSchema: z.object({
      status: z.enum(INTENT_STATUS).optional(),
      limit: z.number().int().min(1).max(300).optional(),
    }),
    permissions: ['agent.read'],
    readOnly: true,
    modes: [AgentMode.AGENT],
    available: plannerOnly,
  })
  async listIntents(
    input: { status?: (typeof INTENT_STATUS)[number]; limit?: number },
    ctx: AgentFunctionContext,
  ) {
    try {
      const intents = await this.exploration.listIntents(ctx.workspaceId, this.taskOf(ctx), input);
      return {
        intents: intents.map((i) => ({
          ...i,
          title: neutralizeTags(i.title),
          summary: neutralizeTags(i.summary),
        })),
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'dispatch_intent',
    description:
      'Dispatch one direction of work. A worker claims it, works it alone and stops. The result reports the assets that were anchored and the ones dropped for being outside the scope, and whether the parent was valid (lineageFallback: the goal stood in). Refused in the wrap-up round.',
    inputSchema: dispatchInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: plannerOnly,
  })
  async dispatchIntent(input: z.infer<typeof dispatchInput>, ctx: AgentFunctionContext) {
    const session = this.sessionOf(ctx);
    if (session.wrapUp) {
      return { error: 'This is the wrap-up round: dispatching is refused. Write the summary instead.' };
    }
    try {
      const result = await this.exploration.dispatchIntent({
        workspaceId: ctx.workspaceId,
        taskId: session.taskId,
        title: input.title,
        summary: input.objective,
        data: {
          ...(input.expectedOutput ? { expectedOutput: input.expectedOutput } : {}),
          ...(input.context ? { context: input.context } : {}),
          ...(input.mustDo?.length ? { mustDo: input.mustDo } : {}),
          ...(input.mustNot?.length ? { mustNot: input.mustNot } : {}),
        },
        assetIds: input.assetIds,
        parentIds: input.parentIds,
      });
      session.dispatched += 1;
      session.ownBumps += 1;
      return {
        intentId: result.intent.id,
        version: result.intent.version,
        lineageFallback: result.lineageFallback,
        anchoredAssetIds: result.anchoredAssetIds,
        rejectedAssetIds: result.rejectedAssetIds,
        note: [
          result.lineageFallback
            ? 'No valid parent was given, so the goal is its parent. Name the fact or finding that led to an intent in parentIds.'
            : null,
          result.rejectedAssetIds.length > 0
            ? 'Some assets were dropped: they are outside the scope or not assets of this workspace.'
            : null,
          'A worker claims it shortly; its result reaches you in a later round.',
        ]
          .filter(Boolean)
          .join(' '),
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'update_planner_todos',
    description: 'Keep your own checklist of what to look at next. It replaces the previous one and is shown to you at the start of every round.',
    inputSchema: todosInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: plannerOnly,
  })
  async updatePlannerTodos(input: z.infer<typeof todosInput>, ctx: AgentFunctionContext) {
    try {
      await this.exploration.setPlannerTodos(ctx.workspaceId, this.taskOf(ctx), input.todos);
      return { saved: input.todos.length };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'cancel_intent',
    description: 'Call off an intent that is no longer needed. A worker running it is stopped.',
    inputSchema: z.object({ intentId: z.string().uuid() }),
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: plannerOnly,
  })
  async cancelIntent({ intentId }: { intentId: string }, ctx: AgentFunctionContext) {
    const session = this.sessionOf(ctx);
    try {
      const { changed, subagentId } = await this.exploration.cancelIntent(ctx.workspaceId, session.taskId, intentId);
      if (changed) session.ownBumps += 1;
      if (subagentId) await this.explorationFinisher.stopWorkers(ctx.conversationId ?? '', [subagentId]);
      return { intentId, cancelled: changed };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'prove_goal',
    description:
      'End the exploration as proven. Cite the findings that prove the goal: each must be a finding of this exploration that leads back to the goal and whose evidence the server checked verbatim against stored tool output. A finding with unchecked evidence does not count. On success every other intent is called off and the workers stop.',
    inputSchema: proveInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: plannerOnly,
  })
  async proveGoal(input: z.infer<typeof proveInput>, ctx: AgentFunctionContext) {
    const session = this.sessionOf(ctx);
    try {
      const result = await this.exploration.proveGoal({
        workspaceId: ctx.workspaceId,
        taskId: session.taskId,
        findingIds: input.findingIds,
        summary: input.summary,
      });
      if (!result.proven) return { proven: false, reason: result.reason };
      session.proven = true;
      await this.explorationFinisher.stopWorkers(ctx.conversationId ?? '', result.cancelledSubagentIds);
      return { proven: true };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  private sessionOf(ctx: AgentFunctionContext) {
    if (ctx.exploration?.role !== 'planner') throw new Error('Not a planner round');
    return ctx.exploration.session;
  }

  private taskOf(ctx: AgentFunctionContext): string {
    return this.sessionOf(ctx).taskId;
  }
}
