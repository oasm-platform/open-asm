import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { neutralizeTags } from '../agents.workflow';
import { AgentFunction } from './agent-function';
import { errorMessage } from './helpers';
import type { AgentFunctionBuildContext, AgentFunctionContext } from './types';

/** Offered to a worker serving one claimed intent only */
const workerOnly = (ctx: AgentFunctionBuildContext): boolean => ctx.exploration?.role === 'worker';

const recordFactInput = z.object({
  title: z.string().trim().min(3).max(300).describe('One observation, stated so it stands alone: what, where, how you know.'),
  summary: z.string().trim().max(3_000).optional().describe('Detail that backs it: the request, the response line, the version.'),
  assetIds: z.array(z.string().uuid()).max(50).optional().describe('Assets the fact concerns; ids outside the scope are dropped.'),
});

/** What a worker of the exploration engine can call; the run names its intent, the model never does */
@Injectable()
export class ExplorationWorkerTools {
  constructor(readonly exploration: ExplorationService) {}

  @AgentFunction({
    name: 'get_intent_assets',
    description:
      'Your intent (objective, expected output, constraints) and a summary of the assets it is anchored to. Summary fields only: for ports, technologies, URLs or responses of an asset, query the attack surface.',
    permissions: ['asset.read'],
    readOnly: true,
    modes: [AgentMode.AGENT],
    available: workerOnly,
  })
  async getIntentAssets(_input: Record<string, never>, ctx: AgentFunctionContext) {
    const run = this.runOf(ctx);
    try {
      const intent = await this.exploration.getIntent(ctx.workspaceId, run.taskId, run.intentId);
      const assets = await this.exploration.assetSummaries(ctx.workspaceId, intent.assetIds);
      const { expectedOutput, context, mustDo, mustNot } = intent.data;
      return {
        intent: {
          id: intent.id,
          title: neutralizeTags(intent.title),
          objective: neutralizeTags(intent.summary),
          expectedOutput: typeof expectedOutput === 'string' ? neutralizeTags(expectedOutput) : undefined,
          context: typeof context === 'string' ? neutralizeTags(context) : undefined,
          mustDo: Array.isArray(mustDo) ? mustDo.map((m) => neutralizeTags(String(m))) : undefined,
          mustNot: Array.isArray(mustNot) ? mustNot.map((m) => neutralizeTags(String(m))) : undefined,
        },
        assets,
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  @AgentFunction({
    name: 'record_fact',
    description:
      'Record an observation for the planner: a fact the next planning round can build on (an open port, a framework, a login flow, a dead end). Do not use it for a vulnerability you proved: that is propose_vulnerability.',
    inputSchema: recordFactInput,
    permissions: ['agent.write'],
    modes: [AgentMode.AGENT],
    available: workerOnly,
  })
  async recordFact(input: z.infer<typeof recordFactInput>, ctx: AgentFunctionContext) {
    const run = this.runOf(ctx);
    try {
      const result = await this.exploration.addFact({
        workspaceId: ctx.workspaceId,
        taskId: run.taskId,
        intentId: run.intentId,
        title: input.title,
        summary: input.summary,
        assetIds: input.assetIds,
      });
      return {
        factId: result.node.id,
        anchoredAssetIds: result.anchoredAssetIds,
        rejectedAssetIds: result.rejectedAssetIds,
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  private runOf(ctx: AgentFunctionContext) {
    if (ctx.exploration?.role !== 'worker') throw new Error('Not an exploration worker');
    return ctx.exploration;
  }
}
