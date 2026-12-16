import type { EntityManager } from 'typeorm';
import { AgentConversation } from '../entities/agent-conversation.entity';

/** Where the context window of the current model came from. */
export type ContextWindowSource = 'manual' | 'catalog' | 'default';

/** Aggregated stats of one user turn (or one subagent run). */
export interface TurnStats {
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** Share of input tokens served from the provider's prompt cache (0-100). */
  cachePercent: number;
  /** Time spent waiting on the model. */
  modelTimeMs: number;
  /** Step time not spent on the model call (tool execution, incl. approval waits). */
  toolTimeMs: number;
  avgTtftMs: number | null;
  /** Output tokens per second while the model was streaming tokens. */
  responseTokPerSec: number | null;
  /** Output tokens per second over the whole turn wall time. */
  turnTokPerSec: number | null;
  wallTimeMs: number;
  /** Time the turn spent waiting for background subagents (excluded from wallTimeMs). */
  subagentWaitMs: number;
  /** USD; null when the model has no known price. */
  costUsd: number | null;
}

export interface ConversationTotals {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** False once any turn or subagent run had an unknown price. */
  costComplete: boolean;
  turns: number;
}

/** Shape of `agent_conversations.metadata`. */
export interface ConversationMetadata {
  model?: string;
  provider?: string;
  llmConfigId?: string;
  contextWindow?: number;
  contextWindowSource?: ContextWindowSource;
  /** True when the catalog match was a guess (bare model id). */
  catalogEstimated?: boolean;
  /** Reasoning effort the model ran at; null: provider default */
  reasoningEffort?: string | null;
  /** Tokens in the context after the last step (prompt + response). */
  contextUsedTokens?: number;
  lastTurn?: TurnStats;
  totals?: ConversationTotals;
  /** Goal of the current todo list (set_todos), pinned in the prompt */
  goal?: string | null;
  updatedAt?: string;
}

/** One tool call of a subagent step; input/output are JSON text, cut to size. */
export interface SubagentToolCall {
  toolCallId: string;
  toolName: string;
  input: string | null;
  output: string | null;
  error: string | null;
}

/** One model step of a subagent run. */
export interface SubagentStep {
  text: string | null;
  toolCalls: SubagentToolCall[];
}

/** Shape of `agent_subagents.metadata`. */
export interface SubagentMetadata {
  model?: string;
  provider?: string;
  llmConfigId?: string;
  attempts?: number;
  stats?: TurnStats;
  toolsUsed?: string[];
  /** Steps of the current attempt, appended as each one ends. */
  transcript?: SubagentStep[];
  /** Later steps were not recorded: the transcript hit its size budget. */
  transcriptTruncated?: boolean;
  /** Structured task the main agent dispatched (rendered into `task`). */
  brief?: SubagentBrief;
  /** Plan step (todo id) the subagent serves. */
  stepId?: string | null;
  /** Subagents whose results it needs; it is not claimed before they end. */
  after?: string[];
  /** Earlier subagents whose results led to this one (provenance only). */
  derivedFrom?: string[];
  /** Earlier subagent this one follows up (continue_subagent). */
  continuesFrom?: string | null;
  /** Step budget set at dispatch, overriding the definition's. */
  maxSteps?: number;
  /** What the subagent handed back with submit_result. */
  output?: SubagentOutput;
  /** Segments the run has worked through (a segment hands off when its time or steps run out). */
  segments?: number;
  /** Segments finished so far; kept as each one hands off, so a restarted attempt resumes. */
  segmentsDone?: number;
  /** Handoff summary of the last finished segment, the start of the next. */
  segmentSummary?: string;
  /** The last segment ran out of budget too: the result is a report of unfinished work. */
  unfinished?: boolean;
  /** The running exploration task the run serves (set at dispatch, never by a model). */
  taskId?: string;
  /** What the run was assigned inside that task. */
  exploration?: SubagentExploration;
  /** ISO time the result was recorded in the graph; the recorder's sweep skips flagged rows. */
  recordedAt?: string;
}

/** The part of a subagent run that belongs to an exploration task. */
export interface SubagentExploration {
  /** Assets of the task's scope the run was assigned to. */
  assetIds: string[];
  /** Graph nodes the run continues from; the goal stands in when none. */
  parentNodeIds: string[];
}

export interface SubagentBrief {
  objective: string;
  expectedOutput: string;
  context?: string;
  mustDo?: string[];
  mustNot?: string[];
}

export type SubagentOutcome = 'done' | 'partial' | 'blocked';

export interface SubagentFinding {
  title: string;
  severity?: string;
  evidence?: string;
  assetIds?: string[];
  /** Vulnerability class (a CWE id or a short name). */
  class?: string;
  /** URL or host:port where it shows. */
  location?: string;
  /** Steps or requests that reproduce it. */
  replay?: string;
  /** Stored tool outputs that back it (tool call ids). */
  toolCallIds?: string[];
}

/** What a verification run concluded about one candidate. */
export interface SubagentVerdict {
  candidateId: string;
  status: 'confirmed' | 'ruled_out' | 'inconclusive';
  evidence: string;
}

export interface SubagentOutput {
  outcome: SubagentOutcome;
  summary: string;
  facts: { key?: string; value: string; assetIds?: string[] }[];
  findings: SubagentFinding[];
  openQuestions: string[];
  /** Set by a run that verifies a candidate (exploit-verifier, retester). */
  verdict?: SubagentVerdict;
}

export interface MetadataDelta {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  countTurn: boolean;
}

const emptyTotals = (): ConversationTotals => ({
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costComplete: true,
  turns: 0,
});

/** Pure merge used by {@link updateConversationMetadata}. */
export function mergeConversationMetadata(
  current: ConversationMetadata | null | undefined,
  patch: Partial<Omit<ConversationMetadata, 'totals'>>,
  delta?: MetadataDelta,
  now = new Date(),
): ConversationMetadata {
  const next: ConversationMetadata = { ...(current ?? {}), ...patch };
  if (delta) {
    const totals = { ...emptyTotals(), ...(current?.totals ?? {}) };
    totals.inputTokens += delta.inputTokens;
    totals.outputTokens += delta.outputTokens;
    totals.costUsd += delta.costUsd ?? 0;
    totals.costComplete = totals.costComplete && delta.costUsd !== null;
    if (delta.countTurn) totals.turns += 1;
    next.totals = totals;
  }
  next.updatedAt = now.toISOString();
  return next;
}

/**
 * Read-modify-write of a conversation's metadata under a row lock, so turn
 * stats and background subagent totals never overwrite each other.
 *
 * @returns The new metadata, or null when the conversation no longer exists.
 */
export async function updateConversationMetadata(
  manager: EntityManager,
  conversationId: string,
  patch: Partial<Omit<ConversationMetadata, 'totals'>>,
  delta?: MetadataDelta,
): Promise<ConversationMetadata | null> {
  return manager.transaction(async (m) => {
    const row = await m.findOne(AgentConversation, {
      where: { id: conversationId },
      select: ['id', 'metadata'],
      lock: { mode: 'pessimistic_write' },
    });
    if (!row) return null;
    const next = mergeConversationMetadata(row.metadata, patch, delta);
    await m.update(
      AgentConversation,
      { id: conversationId },
      { metadata: next },
    );
    return next;
  });
}
