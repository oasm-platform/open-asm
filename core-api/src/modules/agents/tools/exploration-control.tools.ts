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

/** One wait call returns after this long if the exploration still runs */
export const WAIT_FOR_EXPLORATION_MS = 100_000;
export const POLL_MS = 3_000;
const FINDINGS_MAX = 30;

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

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
      'Hand a goal to the exploration engine: a planner decides the directions, background workers explore them in parallel, and the run ends when the goal is proven, no direction is left, or the budget is spent. Use it for an open-ended goal that needs many parallel lines of work; for a bounded task dispatch a subagent. One exploration runs per conversation. Returns at once; progress shows in the Exploration panel. Then call wait_for_exploration until it ends and report its outcome.',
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
        note: 'The planner wakes in a few seconds. Workers run in the background: call wait_for_exploration to wait for the outcome, then report it to the user.',
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'wait_for_exploration',
    description:
      'Wait for the exploration of this conversation to end (up to about 100 seconds per call). Returns its outcome once it has ended: the status (proven, exhausted, budget_exhausted, stopped, failed), why it ended, the findings and the coverage. While it still runs it returns status "running" with the counts so far: call it again, and tell the user what is in progress if you stop waiting. Write the final report from what it returns.',
    permissions: ['agent.read'],
    readOnly: true,
    modes: [AgentMode.AGENT],
    gate: 'none',
    available: engineEnabled,
  })
  async waitForExploration(_input: Record<string, never>, ctx: AgentFunctionContext) {
    try {
      const task = ctx.conversationId
        ? await this.exploration.taskOfConversation(ctx.workspaceId, ctx.conversationId)
        : null;
      if (!task) return { error: 'There is no exploration in this conversation: start one first.' };

      const deadline = Date.now() + WAIT_FOR_EXPLORATION_MS;
      for (;;) {
        const overview = await this.exploration.overview(task.workspaceId, task.taskId);
        const stopped = ctx.abortSignal?.aborted === true;
        if (overview.status !== 'running' || stopped || Date.now() >= deadline) {
          return outcomeOf(overview);
        }
        await sleep(POLL_MS, ctx.abortSignal);
      }
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'steer_exploration',
    description:
      'Pass the user\'s new guidance to the planner of the running exploration (a narrower scope, a direction to drop or favour, a fact the user knows). Use it whenever the user says something while the exploration runs that should change what it does; the planner reads it before its next round. Do not use it to restate the original goal.',
    inputSchema: z.object({
      text: z.string().trim().min(3).max(2000).describe("The user's guidance, in their words"),
    }),
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: engineEnabled,
  })
  async steerExploration(input: { text: string }, ctx: AgentFunctionContext) {
    try {
      const running = ctx.conversationId
        ? await this.exploration.runningTaskOfConversation(ctx.conversationId)
        : null;
      if (!running || running.workspaceId !== ctx.workspaceId) {
        return { error: 'There is no exploration running in this conversation to steer.' };
      }
      await this.exploration.addHint({
        workspaceId: running.workspaceId,
        taskId: running.taskId,
        title: `The user says: ${input.text}`.slice(0, 120),
        summary: input.text,
      });
      return { delivered: true, note: 'The planner reads it before its next round.' };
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

/** What the agent needs to report: how it ended, the findings, how much was covered */
function outcomeOf(overview: Awaited<ReturnType<ExplorationService['overview']>>) {
  const running = overview.status === 'running';
  return {
    status: overview.status,
    endReason: overview.endReason,
    goal: overview.goal,
    counts: overview.counts,
    coverage: overview.coverage,
    findings: overview.nodes
      .filter((n) => n.kind === 'finding')
      .slice(0, FINDINGS_MAX)
      .map((n) => ({ title: n.title, summary: n.summary })),
    ...(overview.truncated ? { truncated: true } : {}),
    ...(running
      ? { note: 'Still running: call wait_for_exploration again, or tell the user it is still in progress.' }
      : {}),
  };
}
