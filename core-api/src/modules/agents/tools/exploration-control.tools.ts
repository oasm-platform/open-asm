import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { neutralizeTags } from '../agents.workflow';
import { ConversationTodosService } from '../conversation-todos.service';
import { AgentConversation } from '../entities/agent-conversation.entity';
import { ExplorationCoverageService } from '../exploration/exploration-coverage.service';
import { ExplorationTaskFinisher } from '../exploration/task-finisher';
import { AgentFunction } from './agent-function';
import { errorMessage } from './helpers';
import type { AgentFunctionBuildContext, AgentFunctionContext } from './types';

const logger = new Logger('ExplorationControlTools');

/** The matrix the overview carries is a glance; the full one is a route of the console */
const MATRIX_ROWS = 25;

/** Only in a chat turn (the completions service sets the role in Agent mode) */
const inChatTurn = (ctx: AgentFunctionBuildContext): boolean => ctx.exploration?.role === 'chat';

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
    .describe('Freeze the scope to these assets (ids from query_attack_surface). Without it the whole workspace is in scope; the guard still checks every subagent command against the targets and project scope.'),
});

const proveInput = z.object({
  findingIds: z
    .array(z.string().uuid())
    .min(1)
    .max(20)
    .describe('Ids of the finding nodes that prove the goal (from get_exploration_overview).'),
  summary: z.string().trim().max(1_000).optional().describe('One or two sentences: what was proven and how.'),
});

const endInput = z.object({
  reason: z
    .string()
    .trim()
    .min(5)
    .max(1_000)
    .describe('Why nothing is left to try: what was covered, what was ruled out, what could not be reached.'),
});

/**
 * The orchestrator's exploration tools (Agent mode): it sets
 * the goal, reads the graph and the coverage, dispatches specialists with
 * `dispatch_subagent` (their results land in the graph on their own) and
 * ends the exploration. The run supplies the task: the model never names one.
 */
@Injectable()
export class ExplorationControlTools {
  constructor(
    readonly exploration: ExplorationService,
    // Named like the other tool classes' services so the spec helpers can mock it
    @InjectRepository(AgentConversation)
    readonly conversationRepository: Repository<AgentConversation>,
    readonly conversationTodos: ConversationTodosService,
    readonly explorationFinisher: ExplorationTaskFinisher,
    readonly explorationCoverage: ExplorationCoverageService,
  ) {}

  @AgentFunction({
    name: 'start_exploration',
    description:
      'Set the goal of the exploration of this conversation: the shared graph where every specialist you dispatch records its facts, candidate vulnerabilities and findings. It does not run anything by itself: afterwards you write your todos (set_todos), read the coverage matrix (get_exploration_overview) and dispatch specialists in parallel (dispatch_subagent). Starting clears the todo list of an earlier exploration. One exploration runs per conversation; it ends with prove_goal or end_exploration.',
    inputSchema: startInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: inChatTurn,
  })
  async startExploration(input: z.infer<typeof startInput>, ctx: AgentFunctionContext) {
    try {
      const { conversationId, userId } = ctx;
      if (!conversationId || !userId) {
        return { error: 'An exploration needs a conversation and a user: this run has none.' };
      }
      const goal = input.goal ?? (await this.conversationGoal(ctx.workspaceId, conversationId));
      if (!goal) {
        return { error: 'No goal: state one in the call, or set the conversation goal first.' };
      }
      const started = await this.exploration.start({
        workspaceId: ctx.workspaceId,
        conversationId,
        createdBy: userId,
        goal,
        scopeAssetIds: input.assetIds,
      });
      // Only after a start that went through: a refused one (409) leaves the
      // todos of the exploration that is running
      await this.conversationTodos
        .resetForNewExploration(conversationId, ctx.emitter)
        .catch((error) => logger.warn(`Todos of ${conversationId} not reset: ${errorMessage(error)}`));
      return {
        taskId: started.taskId,
        scopeSize: started.scopeSize,
        note: 'Started. Next: write your todos with set_todos, read get_exploration_overview (coverage matrix) to see what is not covered yet, then dispatch specialists in parallel with dispatch_subagent. Their results reach the graph on their own.',
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'get_exploration_overview',
    description:
      'The state of the exploration: goal, status, counts (facts, candidates open/confirmed/ruled out, findings, hints), coverage of the assets in scope, the short coverage matrix (what each specialist did on each asset), the candidates still open, and the newest nodes of the graph with their parents. Read it before every dispatch so a specialist does not repeat a cell that is done, and again before you end. Also works after the exploration ended, to write the report.',
    permissions: ['agent.read'],
    readOnly: true,
    modes: [AgentMode.AGENT],
    gate: 'none',
    available: inChatTurn,
  })
  async getExplorationOverview(_input: Record<string, never>, ctx: AgentFunctionContext) {
    try {
      const task = ctx.conversationId
        ? await this.exploration.taskOfConversation(ctx.workspaceId, ctx.conversationId)
        : null;
      if (!task) return { error: 'There is no exploration in this conversation: start one first.' };

      const overview = await this.exploration.overview(task.workspaceId, task.taskId);
      const coverageMatrix = await this.shortMatrix(task.workspaceId, task.taskId);
      return {
        ...overview,
        goal: neutralizeTags(overview.goal),
        endReason: overview.endReason === null ? null : neutralizeTags(overview.endReason),
        // Written by subagents (a candidate's title is their words): neutral before the prompt
        openCandidates: overview.openCandidates.map(neutralNode),
        nodes: overview.nodes.map(neutralNode),
        ...(coverageMatrix ? { coverageMatrix } : {}),
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'prove_goal',
    description:
      'End the exploration as proven. Cite the findings that prove the goal: each must be a finding of this exploration that leads back to the goal and whose evidence the server checked verbatim against stored tool output; a high or critical finding also needs a run other than its finder to have confirmed it (dispatch an exploit-verifier on its candidate). A refused proof says why and changes nothing. On success every run of this exploration still going is stopped.',
    inputSchema: proveInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    gate: 'none',
    available: inChatTurn,
  })
  async proveGoal(input: z.infer<typeof proveInput>, ctx: AgentFunctionContext) {
    try {
      const running = await this.runningTask(ctx);
      if (!running) return noRunningExploration();
      const result = await this.exploration.proveGoal({
        workspaceId: ctx.workspaceId,
        taskId: running.taskId,
        findingIds: input.findingIds,
        summary: input.summary,
      });
      if (!result.proven) return { proven: false, reason: result.reason };
      // The proof is committed: a failure to stop the runs must not read as a failed proof, or the model retries an ended task
      try {
        await this.explorationFinisher.stopTaskRuns(ctx.conversationId ?? '', running.taskId);
      } catch (error) {
        logger.warn(`Exploration ${running.taskId} is proven but stopping its runs failed: ${errorMessage(error)}`);
      }
      return { proven: true, note: 'The exploration ended and its running subagents were stopped. Dispatch the reporter, or write the final report from the overview.' };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'end_exploration',
    description:
      'End the exploration as exhausted: the goal is not proven and nothing worth trying is left (the coverage matrix is covered, candidates are confirmed or ruled out). Every run of this exploration still going is stopped. Give the reason in a sentence or two: it goes into the report. Use prove_goal instead when findings prove the goal.',
    inputSchema: endInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    gate: 'none',
    available: inChatTurn,
  })
  async endExploration(input: z.infer<typeof endInput>, ctx: AgentFunctionContext) {
    try {
      const running = await this.runningTask(ctx);
      if (!running) return noRunningExploration();
      await this.explorationFinisher.finish(
        { workspaceId: ctx.workspaceId, taskId: running.taskId, conversationId: ctx.conversationId ?? '' },
        'exhausted',
        input.reason,
      );
      return { ended: true, status: 'exhausted' };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  /** The exploration this conversation has running, of this workspace */
  private async runningTask(ctx: AgentFunctionContext) {
    const running = ctx.conversationId
      ? await this.exploration.runningTaskOfConversation(ctx.conversationId)
      : null;
    return running && running.workspaceId === ctx.workspaceId ? running : null;
  }

  /** A glance at the coverage matrix; never fails the overview it belongs to */
  private async shortMatrix(workspaceId: string, taskId: string) {
    try {
      const matrix = await this.explorationCoverage.matrix(workspaceId, taskId, {
        page: 1,
        limit: MATRIX_ROWS,
      });
      return {
        // Names of runs, chosen by members: neutral before the prompt
        specialists: matrix.specialists.map(neutralizeTags),
        total: matrix.total,
        rows: matrix.rows.slice(0, MATRIX_ROWS).map((row) => ({
          assetId: row.assetId,
          asset: neutralizeTags(row.assetName),
          // A cell never run says nothing the asset having no cells does not
          cells: row.cells
            .filter((c) => c.status !== 'not_run')
            .map((c) => ({ ...c, specialist: neutralizeTags(c.specialist) })),
        })),
      };
    } catch (error) {
      logger.warn(`Coverage matrix of ${taskId} not read: ${errorMessage(error)}`);
      return null;
    }
  }

  private async conversationGoal(workspaceId: string, conversationId: string): Promise<string | undefined> {
    const conversation = await this.conversationRepository.findOne({
      where: { id: conversationId, workspaceId },
      select: ['id', 'metadata'],
    });
    const goal = conversation?.metadata?.goal;
    return typeof goal === 'string' && goal.trim() ? goal.trim() : undefined;
  }
}

const noRunningExploration = () => ({
  error: 'There is no exploration running in this conversation: start one first.',
});

/** A node of the overview with the text of its writer made safe to put in a prompt */
const neutralNode = <T extends { title: string; summary: string }>(node: T): T => ({
  ...node,
  title: neutralizeTags(node.title),
  summary: neutralizeTags(node.summary),
});
