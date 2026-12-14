import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { OperatorQuestionsService } from '../run-control/operator-questions';
import { AgentFunction } from './agent-function';
import type { AgentFunctionBuildContext, AgentFunctionContext } from './types';

/** The planner and the workers of the engine; a chat turn has the person right there */
const inEngine = (ctx: AgentFunctionBuildContext): boolean =>
  ctx.exploration?.role === 'planner' || ctx.exploration?.role === 'worker';

/** Answers that are secrets whatever the model says: they reach the waiting run and nothing else (decision D3) */
const ALWAYS_SENSITIVE = new Set(['otp', 'credential', 'captcha']);

const askInput = z.object({
  question: z.string().trim().min(5).max(1_000).describe('What you need, standing alone: the person sees only this.'),
  kind: z
    .enum(['otp', 'captcha', 'decision', 'credential'])
    .describe('otp / captcha / credential: a value only the person has. decision: a choice that is theirs to make.'),
  options: z.array(z.string().trim().min(1).max(200)).min(2).max(10).optional().describe('For a decision: the answers on offer.'),
  sensitive: z.boolean().optional().describe('Set when the answer is a secret. OTP, captcha and credential answers always are.'),
});

/**
 * `ask_operator`: the one thing a run of the engine may block on. It has no
 * approval gate (`gate: 'none'`): it is how an unattended worker reaches a
 * person, who answers from the console on whichever instance they reach.
 */
@Injectable()
export class OperatorTools {
  constructor(
    readonly operatorQuestions: OperatorQuestionsService,
    readonly exploration: ExplorationService,
  ) {}

  @AgentFunction({
    name: 'ask_operator',
    description:
      'Ask the person who owns this conversation for something no tool can find: a one-time code, a captcha, a credential, or a decision. It waits for up to five minutes. Answers to codes, captchas and credentials reach you only: they are never stored, so never repeat one in a fact, a note or your final answer. Answers to decisions are also shown to the planner. If no answer comes, carry on without it or report that you are blocked; do not ask the same thing again at once.',
    inputSchema: askInput,
    permissions: ['agent.read'],
    modes: [AgentMode.AGENT],
    gate: 'none',
    available: inEngine,
  })
  async askOperator(input: z.infer<typeof askInput>, ctx: AgentFunctionContext) {
    const run = ctx.exploration;
    if (!ctx.conversationId || !ctx.userId || (run?.role !== 'planner' && run?.role !== 'worker')) {
      return { error: 'There is no one to ask in this run.' };
    }
    const sensitive = input.sensitive === true || ALWAYS_SENSITIVE.has(input.kind);
    const outcome = await this.operatorQuestions.ask({
      workspaceId: ctx.workspaceId,
      conversationId: ctx.conversationId,
      userId: ctx.userId,
      question: input.question,
      kind: input.kind,
      options: input.options,
      sensitive,
      taskId: run.taskId,
      agentName: ctx.agentName,
      abortSignal: ctx.abortSignal,
    });

    if (outcome.answered) {
      // A secret is returned to the caller and goes nowhere else
      if (!sensitive) {
        await this.exploration
          .addHint({
            workspaceId: ctx.workspaceId,
            taskId: run.taskId,
            title: `Operator answered: ${input.question}`,
            summary: outcome.answer,
          })
          .catch(() => undefined);
      }
      return { answered: true, answer: outcome.answer, sensitive };
    }

    if (outcome.reason === 'timeout' && run.role === 'worker') {
      await this.exploration
        .addFact({
          workspaceId: ctx.workspaceId,
          taskId: run.taskId,
          intentId: run.intentId,
          title: `Blocked waiting for the operator: ${input.question}`.slice(0, 300),
          summary: 'No answer arrived in time.',
        })
        .catch(() => undefined);
    }
    return {
      answered: false,
      reason: outcome.reason,
      note: 'No answer: carry on without it, or report what is blocked.',
    };
  }
}
