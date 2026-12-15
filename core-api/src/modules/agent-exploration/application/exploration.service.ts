import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { AssetsService } from '@/modules/assets/assets.service';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isUUID } from 'class-validator';
import { In } from 'typeorm';
import { resolveAnchors } from '../domain/anchor-scope';
import {
  ExplorationTask,
  NODE_TITLE_MAX,
  type DomainEvent,
  type EvidenceVerdict,
  type GraphNode,
  type NodeContent,
} from '../domain/exploration-task.aggregate';
import {
  ExplorationRepository,
  type Anchor,
  type AnchorCell,
} from '../domain/exploration.repository';
import {
  checkGoalProof,
  isIndependentlyVerified,
  normalizeSeverity,
  reachesGoal,
  type ProofNode,
} from '../domain/goal-proof';
import { resolveParents } from '../domain/lineage';
import type { CandidateStatus, NodeKind, TaskStatus } from '../domain/node-kind';
import type {
  ResultCandidate,
  ResultFact,
  RunLinks,
  SubagentResultInput,
  VerdictContent,
  VerdictStatus,
} from '../domain/subagent-result';
import { EXPLORATION_EVENTS, type ExplorationEventPayload } from './exploration.events';

// The agents module maps its own subagent output onto these
export type {
  ResultCandidate,
  ResultFact,
  ResultVerdict,
  RunLinks,
  RunOutcome,
  SubagentResultInput,
  VerdictContent,
  VerdictStatus,
} from '../domain/subagent-result';

const SUMMARY_MAX_LENGTH = 4_000;
const REASON_MAX_LENGTH = 1_000;
/** Serialized size of a node's `data` */
const DATA_MAX_LENGTH = 16_000;
const MAX_ANCHORS_PER_CALL = 500;
const MAX_SCOPE_ASSETS = 10_000;
/** Ids per `IN (...)` of a count over assets */
const ASSET_COUNT_CHUNK = 5_000;
/** Findings one proof of the goal may cite */
const PROOF_MAX_FINDINGS = 20;
/** A save that loses the optimistic race reloads and applies the write again */
const MAX_WRITE_ATTEMPTS = 5;

/** What one run's result may carry into the graph; the rest is dropped */
const RESULT_MAX_FACTS = 50;
const RESULT_MAX_CANDIDATES = 50;
const RESULT_MAX_QUESTIONS = 20;
const FACT_VALUE_MAX_LENGTH = 4_000;
const FACT_KEY_MAX_LENGTH = 200;
const QUESTION_MAX_LENGTH = 1_000;
const SPECIALIST_MAX_LENGTH = 100;
const OBJECTIVE_MAX_LENGTH = 500;
const SEVERITY_MAX_LENGTH = 20;
const CLASS_MAX_LENGTH = 60;
const LOCATION_MAX_LENGTH = 500;
const REPLAY_MAX_LENGTH = 4_000;
const TOOL_CALL_IDS_MAX = 20;
const TOOL_CALL_ID_MAX_LENGTH = 100;

const GRAPH_PAGE_DEFAULT = 100;
const GRAPH_PAGE_MAX = 200;
const GRAPH_SUMMARY_CHARS = 500;

const OVERVIEW_MAX_CHARS = 12_000;
const OVERVIEW_TITLE_CHARS = 200;
const OVERVIEW_SUMMARY_CHARS = 300;
const OVERVIEW_MAX_OPEN_CANDIDATES = 50;

export interface StartExplorationInput {
  workspaceId: string;
  conversationId: string;
  createdBy: string;
  goal: string;
  /** Assets the run may anchor to; absent or empty means the whole workspace */
  scopeAssetIds?: string[];
}

export interface StartedExploration {
  taskId: string;
  goalNodeId: string;
  /** Number of assets frozen into the scope, null for the whole workspace */
  scopeSize: number | null;
  /** Requested scope ids left out: not assets of the workspace, not UUIDs, or past the cap */
  rejectedScopeAssetIds: string[];
}

export interface AnchorResult {
  anchoredAssetIds: string[];
  rejectedAssetIds: string[];
}

export interface RecordRunResultInput {
  workspaceId: string;
  taskId: string;
  subagentId: string;
  result: SubagentResultInput;
  links: RunLinks;
}

export interface RecordedRunResult {
  /** False when the task ended or the run already has its Result */
  changed: boolean;
  resultNodeId: string | null;
  /** A requested parent was missing or invalid, so the goal stands in */
  lineageFallback: boolean;
  createdNodes: number;
  /** Facts and candidates already in the graph */
  duplicates: number;
  /** Every candidate of the run, new or matched, for the orchestrator to verify */
  candidates: Array<{ id: string; title: string; duplicate: boolean }>;
  /** Asset ids the run named that the task may not anchor to */
  rejectedAssetIds: string[];
}

export interface ApplyVerdictInput {
  workspaceId: string;
  taskId: string;
  candidateNodeId: string;
  /** The verification run; never the run that raised the candidate */
  verifierSubagentId: string;
  status: VerdictStatus;
  evidence: string;
}

export interface AppliedVerdictResult {
  changed: boolean;
  candidateStatus: CandidateStatus;
  verdictNodeId: string | null;
}

export interface AddFindingInput {
  workspaceId: string;
  taskId: string;
  subagentId: string;
  title: string;
  summary?: string;
  data?: Record<string, unknown>;
  /**
   * Rating of the finding. Prefer the stored vulnerability's over the model's.
   * The proof of a goal asks more of anything not explicitly low, medium or info.
   */
  severity?: string;
  assetIds?: string[];
  parentIds?: string[];
  vulnerabilityId?: string;
  /** What the review service decided about the cited evidence, never model input */
  evidenceVerdict: EvidenceVerdict | null;
}

export interface AddedFindingResult extends AnchorResult {
  /** False for a task that ended, or a repeat of the same run and vulnerability (then `node` is the finding already there) */
  changed: boolean;
  node: { id: string; kind: NodeKind; title: string } | null;
  lineageFallback: boolean;
  confirmedCandidateIds: string[];
  /** Parent candidates that were already ruled out: linked, but still closed */
  ruledOutCandidateIds: string[];
}

export interface PrepareAssignmentInput {
  workspaceId: string;
  taskId: string;
  assetIds?: string[];
  parentNodeIds?: string[];
}

/** What a dispatch may keep of what it asked for; nothing is written */
export interface PreparedAssignment {
  taskId: string;
  /** In scope and in the workspace */
  assetIds: string[];
  rejectedAssetIds: string[];
  /** Valid parents, or the goal when none is */
  parentNodeIds: string[];
  lineageFallback: boolean;
}

/** A task as the orchestrator sees it, without its graph */
export interface TaskView {
  id: string;
  conversationId: string;
  workspaceId: string;
  createdBy: string;
  status: TaskStatus;
  endReason: string | null;
  goal: string;
  graphVersion: number;
  /** Frozen scope; null means the whole workspace */
  scopeAssetIds: string[] | null;
}

export interface AssetSummary {
  id: string;
  value: string;
  isEnabled: boolean;
  lastSeenAt: Date | null;
  isPrimary: boolean;
}

export interface GraphNodeView {
  id: string;
  kind: NodeKind;
  title: string;
  /** Cut: the page is for drawing a graph, not for reading every report */
  summary: string;
  status: CandidateStatus | null;
  actor: string;
  subagentId: string | null;
  vulnerabilityId: string | null;
  createdAt: Date | undefined;
}

export interface GraphPage {
  nodes: GraphNodeView[];
  edges: Array<{ fromId: string; toId: string; kind: string }>;
  total: number;
  page: number;
  limit: number;
  hasNextPage: boolean;
}

export type ProveGoalResult = { proven: true } | { proven: false; reason: string };

export interface OverviewNode {
  id: string;
  kind: NodeKind;
  title: string;
  summary: string;
  status: CandidateStatus | null;
  /** The run that wrote it, for `from` when a verifier follows up */
  subagentId: string | null;
  parents: string[];
}

export interface ExplorationOverview {
  taskId: string;
  status: TaskStatus;
  endReason: string | null;
  goal: string;
  graphVersion: number;
  counts: {
    /** Runs that handed a result back */
    runs: number;
    /** Facts without the per-run Results */
    facts: number;
    candidates: { open: number; confirmed: number; ruledOut: number };
    findings: number;
    hints: number;
  };
  coverage: { anchoredAssets: number; totalAssets: number; ratio: number };
  /** Candidates still waiting for a verdict, oldest first */
  openCandidates: OverviewNode[];
  /** Newest first, without the goal, within a fixed character budget */
  nodes: OverviewNode[];
  truncated: boolean;
}

export type CoverageCell = AnchorCell;

/** The text a writer sent, cut to the column and refused when blank */
function cleanTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new InvalidInputError('A title is required');
  return trimmed.slice(0, NODE_TITLE_MAX);
}

/**
 * Data keys only the graph writes (a Result's `result`, a signature, a verdict,
 * the goal's scope, the review service's evidence verdict): a caller's copy is
 * dropped so it can never pass for the graph's own.
 */
const RESERVED_DATA_KEYS = [
  'result',
  'signature',
  'verdict',
  'candidateId',
  'ruledOut',
  'scopeAssetIds',
  'evidenceVerdict',
] as const;

function cleanContent(input: { title: string; summary?: string; data?: Record<string, unknown> }): NodeContent {
  if (input.data && JSON.stringify(input.data).length > DATA_MAX_LENGTH) {
    throw new InvalidInputError('Node data is too large');
  }
  let data = input.data;
  if (data) {
    data = { ...data };
    for (const key of RESERVED_DATA_KEYS) delete data[key];
  }
  return {
    title: cleanTitle(input.title),
    summary: input.summary?.slice(0, SUMMARY_MAX_LENGTH),
    data,
  };
}

const cut = (text: string | undefined, max: number): string | undefined => {
  const trimmed = text?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

/** A run's result as the graph accepts it: blank entries gone, every text cut, counts capped */
function cleanResult(result: SubagentResultInput): SubagentResultInput {
  const facts: ResultFact[] = [];
  for (const fact of result.facts) {
    const value = cut(fact.value, FACT_VALUE_MAX_LENGTH);
    if (value) facts.push({ value, key: cut(fact.key, FACT_KEY_MAX_LENGTH), assetIds: fact.assetIds });
  }
  const candidates: ResultCandidate[] = [];
  for (const candidate of result.candidates) {
    const title = cut(candidate.title, NODE_TITLE_MAX);
    if (!title) continue;
    candidates.push({
      title,
      severity: cut(candidate.severity, SEVERITY_MAX_LENGTH)?.toLowerCase(),
      evidence: cut(candidate.evidence, SUMMARY_MAX_LENGTH),
      assetIds: candidate.assetIds,
      class: cut(candidate.class, CLASS_MAX_LENGTH),
      location: cut(candidate.location, LOCATION_MAX_LENGTH),
      replay: cut(candidate.replay, REPLAY_MAX_LENGTH),
      toolCallIds: candidate.toolCallIds
        ?.slice(0, TOOL_CALL_IDS_MAX)
        .map((id) => id.slice(0, TOOL_CALL_ID_MAX_LENGTH)),
    });
  }
  return {
    outcome: result.outcome,
    summary: result.summary.trim().slice(0, SUMMARY_MAX_LENGTH),
    specialist: cut(result.specialist, SPECIALIST_MAX_LENGTH),
    objective: cut(result.objective, OBJECTIVE_MAX_LENGTH),
    facts: facts.slice(0, RESULT_MAX_FACTS),
    candidates: candidates.slice(0, RESULT_MAX_CANDIDATES),
    openQuestions: result.openQuestions
      .map((q) => cut(q, QUESTION_MAX_LENGTH))
      .filter((q): q is string => q !== undefined)
      .slice(0, RESULT_MAX_QUESTIONS),
  };
}

/**
 * Use cases of the exploration graph. It owns no LLM and no queue: the agents
 * module calls it (the orchestrator's tools, the recorder of finished runs),
 * and it announces what changed on the in-process event emitter after each
 * committed write.
 */
@Injectable()
export class ExplorationService {
  private readonly logger = new Logger(ExplorationService.name);

  constructor(
    private readonly repo: ExplorationRepository,
    private readonly assets: AssetsService,
    private readonly events: EventEmitter2,
  ) {}

  async start(input: StartExplorationInput): Promise<StartedExploration> {
    const goal = cleanTitle(input.goal);
    if (
      !isUUID(input.conversationId) ||
      !isUUID(input.workspaceId) ||
      !(await this.repo.conversationInWorkspace(input.conversationId, input.workspaceId))
    ) {
      throw new NotFoundError('Conversation not found');
    }
    // An empty list is no scope at all: the whole workspace
    const requested = input.scopeAssetIds?.length ? [...new Set(input.scopeAssetIds)] : undefined;
    let scope: string[] | undefined;
    let rejectedScopeAssetIds: string[] = [];
    if (requested) {
      const { found } = await this.assetsOfWorkspace(input.workspaceId, requested.slice(0, MAX_SCOPE_ASSETS));
      // A scope that came out empty would freeze a run that can anchor nothing
      if (found.length === 0) throw new InvalidInputError('None of the requested scope assets could be used');
      const usable = new Set(found);
      rejectedScopeAssetIds = requested.filter((id) => !usable.has(id));
      scope = found;
    }

    const task = ExplorationTask.start({
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      createdBy: input.createdBy,
      goal,
      scopeAssetIds: scope,
    });
    await this.repo.save(task);
    this.publish(task);
    return { taskId: task.id, goalNodeId: task.goal.id, scopeSize: scope?.length ?? null, rejectedScopeAssetIds };
  }

  /**
   * What a finished subagent run handed back: its Result, facts, candidates and
   * open questions. A run that already has its Result, or a task that ended,
   * is `changed: false`, so a repeated event or a late report fails nothing.
   * Assets the task may not anchor to are dropped and reported.
   */
  async recordRunResult(input: RecordRunResultInput): Promise<RecordedRunResult> {
    this.assertSubagentId(input.subagentId);
    const cleaned = cleanResult(input.result);
    const unchanged = (rejectedAssetIds: string[] = []): { result: RecordedRunResult; unchanged: true } => ({
      result: {
        changed: false,
        resultNodeId: null,
        lineageFallback: false,
        createdNodes: 0,
        duplicates: 0,
        candidates: [],
        rejectedAssetIds,
      },
      unchanged: true,
    });
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      if (task.status !== 'running') return unchanged();
      const requested = [...cleaned.facts, ...cleaned.candidates].flatMap((item) => item.assetIds ?? []);
      const { accepted, rejected } = await this.acceptAssets(task, requested);
      const keep = (ids: string[] | undefined) => (ids ?? []).filter((id) => accepted.has(id));
      const recorded = task.recordRunResult(
        input.subagentId,
        {
          ...cleaned,
          facts: cleaned.facts.map((f) => ({ ...f, assetIds: keep(f.assetIds) })),
          candidates: cleaned.candidates.map((c) => ({ ...c, assetIds: keep(c.assetIds) })),
        },
        input.links,
      );
      if (!recorded.changed) return unchanged(rejected);
      return {
        result: {
          changed: true,
          resultNodeId: recorded.resultNodeId,
          lineageFallback: recorded.lineageFallback,
          createdNodes: recorded.created.length,
          duplicates: recorded.duplicates.length,
          candidates: recorded.candidates,
          rejectedAssetIds: rejected,
        },
        anchors: recorded.created.flatMap((n) => n.assetIds.map((assetId) => ({ nodeId: n.id, assetId }))),
      };
    });
  }

  /**
   * A verifier's conclusion about a candidate. A candidate is judged by a run
   * other than its own; a repeat of the same verdict changes nothing.
   */
  async applyVerdict(input: ApplyVerdictInput): Promise<AppliedVerdictResult> {
    this.assertSubagentId(input.verifierSubagentId);
    if (!isUUID(input.candidateNodeId)) throw new NotFoundError('Candidate not found');
    const verdict: VerdictContent = {
      status: input.status,
      evidence: input.evidence.trim().slice(0, SUMMARY_MAX_LENGTH),
    };
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      const applied = task.applyVerdict(input.candidateNodeId, verdict, input.verifierSubagentId);
      const result: AppliedVerdictResult = {
        changed: applied.changed,
        candidateStatus: applied.candidate.status ?? 'open',
        verdictNodeId: applied.verdictNode?.id ?? null,
      };
      if (!applied.changed) return { result, unchanged: true };
      // The verdict fact is about the candidate's assets
      const anchors: Anchor[] = applied.verdictNode
        ? (await this.repo.listAnchoredAssets(applied.candidate.id)).map((assetId) => ({
            nodeId: (applied.verdictNode as GraphNode).id,
            assetId,
          }))
        : [];
      return { result, anchors };
    });
  }

  /**
   * A vulnerability a run registered (the `propose_vulnerability` hook of any
   * run of the task). A different run proving a candidate confirms it, but only
   * when the review service checked the proving run's evidence (Q16).
   */
  async addFinding(input: AddFindingInput): Promise<AddedFindingResult> {
    this.assertSubagentId(input.subagentId);
    if (input.vulnerabilityId !== undefined && !isUUID(input.vulnerabilityId)) {
      throw new InvalidInputError('A valid vulnerability id is required');
    }
    const claimed = input.severity ?? (typeof input.data?.severity === 'string' ? input.data.severity : undefined);
    const severity = normalizeSeverity(claimed);
    // Only the normalized rating is kept; a raw one in the data never reaches the node
    const data = { ...input.data };
    delete data.severity;
    const content = cleanContent({
      title: input.title,
      summary: input.summary,
      data: { ...data, ...(severity ? { severity } : {}) },
    });
    return this.mutate<AddedFindingResult>(input.workspaceId, input.taskId, async (task) => {
      const added = task.addFinding(
        input.subagentId,
        content,
        input.parentIds ?? [],
        input.vulnerabilityId ?? null,
        input.evidenceVerdict,
      );
      if (!added.changed || !added.node) {
        return {
          result: {
            changed: false,
            node: added.node ? briefOf(added.node) : null,
            lineageFallback: false,
            confirmedCandidateIds: [],
            ruledOutCandidateIds: [],
            anchoredAssetIds: [],
            rejectedAssetIds: [],
          },
          unchanged: true,
        };
      }
      const anchored = await this.anchorsFor(task, added.node.id, input.assetIds);
      return {
        result: {
          changed: true,
          node: briefOf(added.node),
          lineageFallback: added.lineageFallback,
          confirmedCandidateIds: added.confirmedCandidateIds,
          ruledOutCandidateIds: added.ruledOutCandidateIds,
          ...anchored.report,
        },
        anchors: anchored.anchors,
      };
    });
  }

  /** Operator input; kept after the end of the task, but only a running one counts as a graph change */
  async addHint(input: {
    workspaceId: string;
    taskId: string;
    title: string;
    summary?: string;
    data?: Record<string, unknown>;
  }): Promise<{ id: string }> {
    const content = cleanContent(input);
    return this.mutate(input.workspaceId, input.taskId, (task) => {
      const node = task.addHint(content);
      return Promise.resolve({ result: { id: node.id } });
    });
  }

  async anchor(input: {
    workspaceId: string;
    taskId: string;
    nodeId: string;
    assetIds: string[];
  }): Promise<AnchorResult> {
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      if (task.status !== 'running') throw new ConflictError('The exploration has ended');
      if (!task.nodes.some((n) => n.id === input.nodeId)) throw new NotFoundError('Node not found');
      const anchored = await this.anchorsFor(task, input.nodeId, input.assetIds);
      return { result: anchored.report, anchors: anchored.anchors };
    });
  }

  /**
   * What a dispatch may attach to a run: the requested assets inside the
   * scope and workspace, and the parents that are nodes of this task (the goal
   * when none is). Writes nothing. A task that ended refuses it.
   */
  async prepareAssignment(input: PrepareAssignmentInput): Promise<PreparedAssignment> {
    const task = await this.loadTask(input.workspaceId, input.taskId);
    if (task.status !== 'running') throw new ConflictError('The exploration has ended');
    const { accepted, rejected } = await this.acceptAssets(task, input.assetIds ?? []);
    const requestedParents = input.parentNodeIds ?? [];
    const { parents, lineageFallback } = resolveParents(task.id, requestedParents, task.nodes, task.goal.id);
    return {
      taskId: task.id,
      assetIds: [...accepted],
      rejectedAssetIds: rejected,
      parentNodeIds: parents,
      lineageFallback: requestedParents.length > 0 && lineageFallback,
    };
  }

  async end(input: {
    workspaceId: string;
    taskId: string;
    status: Exclude<TaskStatus, 'running'>;
    reason: string;
  }): Promise<void> {
    await this.mutate(input.workspaceId, input.taskId, (task) => {
      task.end(input.status, input.reason.slice(0, REASON_MAX_LENGTH));
      return Promise.resolve({ result: undefined });
    });
  }

  /**
   * Ends the task `proven` when every cited node is a finding of this task,
   * leads back to the goal and has an evidence verdict of `evidence_checked`
   * (a finding the server could not check never proves a goal). The verdict is
   * the one the review service wrote on the finding node, never one a model
   * supplies. A high or critical finding also needs an independent
   * confirmation (see `checkGoalProof`). A refusal changes nothing and says why.
   */
  async proveGoal(input: {
    workspaceId: string;
    taskId: string;
    findingIds: string[];
    summary?: string;
  }): Promise<ProveGoalResult> {
    return this.mutate<ProveGoalResult>(input.workspaceId, input.taskId, (task) => {
      if (task.status !== 'running') throw new ConflictError('The exploration has ended');
      const findingIds = [...new Set(input.findingIds)];
      if (findingIds.length > PROOF_MAX_FINDINGS) throw new InvalidInputError('A proof can cite at most 20 findings');
      const cited: ProofNode[] = [];
      for (const id of findingIds) {
        const node = task.nodes.find((n) => n.id === id);
        if (!node) {
          return Promise.resolve({
            result: { proven: false, reason: `Node ${id} is not part of this exploration` },
            unchanged: true,
          });
        }
        cited.push({
          id: node.id,
          kind: node.kind,
          taskId: node.taskId,
          evidenceVerdict: verdictOf(node.data?.evidenceVerdict),
          reachesGoal: reachesGoal(task.edges, node.id, task.goal.id),
          severity: typeof node.data?.severity === 'string' ? node.data.severity : null,
          independentlyVerified: isIndependentlyVerified(task.nodes, task.edges, node.id),
        });
      }
      const proof = checkGoalProof(task.id, cited);
      if (!proof.ok) return Promise.resolve({ result: { proven: false, reason: proof.reason }, unchanged: true });

      const reason = input.summary?.trim() || `Goal proven by finding ${cited.map((c) => c.id).join(', ')}`;
      task.end('proven', reason.slice(0, REASON_MAX_LENGTH));
      return Promise.resolve({ result: { proven: true } });
    });
  }

  /** What the orchestrator reads: counts, coverage, candidates awaiting a verdict and the newest nodes within a fixed size */
  async overview(workspaceId: string, taskId: string): Promise<ExplorationOverview> {
    const task = await this.loadTask(workspaceId, taskId);
    const [anchoredAssets, totalAssets] = await Promise.all([
      this.repo.anchoredAssetIds(task.id).then((ids) => this.assetsInScope(task, ids)),
      this.assetsInScope(task),
    ]);

    const counts: ExplorationOverview['counts'] = {
      runs: 0,
      facts: 0,
      candidates: { open: 0, confirmed: 0, ruledOut: 0 },
      findings: 0,
      hints: 0,
    };
    for (const node of task.nodes) {
      if (node.kind === 'fact') {
        if (node.data?.result === true) counts.runs += 1;
        else counts.facts += 1;
      } else if (node.kind === 'candidate') {
        if (node.status === 'confirmed') counts.candidates.confirmed += 1;
        else if (node.status === 'ruled_out') counts.candidates.ruledOut += 1;
        else counts.candidates.open += 1;
      } else if (node.kind === 'finding') counts.findings += 1;
      else if (node.kind === 'hint') counts.hints += 1;
    }

    const parents = new Map<string, string[]>();
    for (const edge of task.edges) {
      const list = parents.get(edge.toId);
      if (list) list.push(edge.fromId);
      else parents.set(edge.toId, [edge.fromId]);
    }
    const entryOf = (node: GraphNode): OverviewNode => ({
      id: node.id,
      kind: node.kind,
      title: node.title.slice(0, OVERVIEW_TITLE_CHARS),
      summary: (node.summary ?? '').slice(0, OVERVIEW_SUMMARY_CHARS),
      status: node.status,
      subagentId: node.subagentId ?? null,
      parents: parents.get(node.id) ?? [],
    });

    const nodes: OverviewNode[] = [];
    let used = 0;
    let truncated = false;
    for (const node of [...task.nodes].reverse()) {
      if (node.kind === 'goal') continue;
      const entry = entryOf(node);
      const size = entry.title.length + entry.summary.length;
      if (used + size > OVERVIEW_MAX_CHARS) {
        truncated = true;
        break;
      }
      used += size;
      nodes.push(entry);
    }

    return {
      taskId: task.id,
      status: task.status,
      endReason: task.endReason,
      goal: task.goal.title,
      graphVersion: task.graphVersion,
      counts,
      coverage: {
        anchoredAssets,
        totalAssets,
        ratio: totalAssets === 0 ? 0 : Math.min(1, Math.round((anchoredAssets / totalAssets) * 10_000) / 10_000),
      },
      openCandidates: task.nodes
        .filter((n) => n.kind === 'candidate' && n.status === 'open')
        .slice(0, OVERVIEW_MAX_OPEN_CANDIDATES)
        .map(entryOf),
      nodes,
      truncated,
    };
  }

  /**
   * What each run's nodes anchored per asset (facts, candidates and findings),
   * the graph half of the coverage matrix. `assetIds` narrows it to one page
   * of assets; ids that are not UUIDs are ignored. It takes no workspace: the
   * caller has already loaded the task with `getTask(workspaceId, taskId)`.
   */
  async coverageCells(taskId: string, options: { assetIds?: readonly string[] } = {}): Promise<CoverageCell[]> {
    if (!isUUID(taskId)) return [];
    if (!options.assetIds) return this.repo.anchorCells(taskId);
    const valid = [...new Set(options.assetIds)].filter((id) => isUUID(id)).slice(0, MAX_ANCHORS_PER_CALL);
    return valid.length === 0 ? [] : this.repo.anchorCells(taskId, valid);
  }

  /** The newest task of a conversation of this workspace, whatever its status */
  async taskOfConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<{ taskId: string; workspaceId: string; status: TaskStatus } | null> {
    if (!isUUID(conversationId)) return null;
    const latest = await this.repo.latestTaskOfConversation(conversationId);
    return latest && latest.workspaceId === workspaceId ? latest : null;
  }

  /** The task a conversation has running, if any (a stop of the chat run ends it) */
  async runningTaskOfConversation(conversationId: string): Promise<{ taskId: string; workspaceId: string } | null> {
    if (!isUUID(conversationId)) return null;
    const latest = await this.repo.latestTaskOfConversation(conversationId);
    return latest?.status === 'running' ? { taskId: latest.taskId, workspaceId: latest.workspaceId } : null;
  }

  /** Every running task, for the boot sweep */
  listRunningTasks(): Promise<Array<{ taskId: string; workspaceId: string; conversationId: string }>> {
    return this.repo.listRunningTasks();
  }

  async getTask(workspaceId: string, taskId: string): Promise<TaskView> {
    return viewOf(await this.loadTask(workspaceId, taskId));
  }

  /**
   * One bounded page of the graph for the console: nodes oldest first (the
   * goal leads) without their `data`, and the edges touching them.
   */
  async listGraph(
    workspaceId: string,
    taskId: string,
    options: { page?: number; limit?: number },
  ): Promise<GraphPage> {
    const task = await this.loadTask(workspaceId, taskId);
    const limit = Math.min(Math.max(1, Math.floor(finiteOr(options.limit, GRAPH_PAGE_DEFAULT))), GRAPH_PAGE_MAX);
    const page = Math.max(1, Math.floor(finiteOr(options.page, 1)));
    const slice = task.nodes.slice((page - 1) * limit, page * limit);
    const ids = new Set(slice.map((n) => n.id));
    return {
      nodes: slice.map((n) => ({
        id: n.id,
        kind: n.kind,
        title: n.title,
        summary: (n.summary ?? '').slice(0, GRAPH_SUMMARY_CHARS),
        status: n.status,
        actor: n.actor,
        subagentId: n.subagentId ?? null,
        vulnerabilityId: n.vulnerabilityId ?? null,
        createdAt: n.createdAt,
      })),
      edges: task.edges
        .filter((e) => ids.has(e.fromId) || ids.has(e.toId))
        .map(({ fromId, toId, kind }) => ({ fromId, toId, kind })),
      total: task.nodes.length,
      page,
      limit,
      hasNextPage: page * limit < task.nodes.length,
    };
  }

  /**
   * Summary fields of assets of the workspace. Never an asset's HTTP responses:
   * they hold raw bodies, megabytes per asset.
   */
  async assetSummaries(workspaceId: string, assetIds: readonly string[]): Promise<AssetSummary[]> {
    const valid = [...new Set(assetIds)].filter((id) => isUUID(id)).slice(0, MAX_ANCHORS_PER_CALL);
    if (valid.length === 0) return [];
    const rows = await this.assets.assetRepo.find({
      where: { id: In(valid), workspaceId },
      select: { id: true, value: true, isEnabled: true, lastSeenAt: true, isPrimary: true },
    });
    return rows.map((r) => ({
      id: r.id,
      value: r.value,
      isEnabled: r.isEnabled,
      lastSeenAt: r.lastSeenAt ?? null,
      isPrimary: r.isPrimary ?? false,
    }));
  }

  private assertSubagentId(subagentId: string): void {
    if (!isUUID(subagentId)) throw new InvalidInputError('A valid subagent id is required');
  }

  private async loadTask(workspaceId: string, taskId: string): Promise<ExplorationTask> {
    const task = isUUID(taskId) ? await this.repo.load(taskId) : null;
    // Another workspace's task is as absent as a missing one
    if (!task || task.workspaceId !== workspaceId) throw new NotFoundError('Exploration not found');
    return task;
  }

  /**
   * Load, change, save. A save that lost the optimistic race (another write
   * landed in between) reloads and applies the change again; a rule the
   * aggregate refuses is thrown as is. `unchanged` skips the save when the
   * change was a no-op.
   */
  private async mutate<T>(
    workspaceId: string,
    taskId: string,
    apply: (task: ExplorationTask) => Promise<{ result: T; anchors?: Anchor[]; unchanged?: boolean }>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const task = await this.loadTask(workspaceId, taskId);
      const { result, anchors, unchanged } = await apply(task);
      if (unchanged) return result;
      try {
        await this.repo.save(task, { anchors });
      } catch (error) {
        if (error instanceof ConflictError && attempt < MAX_WRITE_ATTEMPTS) continue;
        throw error;
      }
      this.publish(task);
      return result;
    }
  }

  private async anchorsFor(
    task: ExplorationTask,
    nodeId: string,
    requested: readonly string[] | undefined,
  ): Promise<{ report: AnchorResult; anchors: Anchor[] }> {
    const { accepted, rejected } = await this.acceptAssets(task, requested ?? []);
    return {
      report: { anchoredAssetIds: [...accepted], rejectedAssetIds: rejected },
      anchors: [...accepted].map((assetId) => ({ nodeId, assetId })),
    };
  }

  /**
   * Which requested assets the task may anchor to: in its workspace and inside
   * its scope. At most 500 distinct ids are looked at per call; the ones past
   * that are rejected too, never silently dropped.
   */
  private async acceptAssets(
    task: ExplorationTask,
    requested: readonly string[],
  ): Promise<{ accepted: Set<string>; rejected: string[] }> {
    const distinct = [...new Set(requested)];
    const ids = distinct.slice(0, MAX_ANCHORS_PER_CALL);
    const overflow = distinct.slice(MAX_ANCHORS_PER_CALL);
    if (ids.length === 0) return { accepted: new Set(), rejected: [] };
    const { found } = await this.assetsOfWorkspace(task.workspaceId, ids);
    const scope = task.scopeAssetIds;
    const resolved = resolveAnchors(ids, new Set(found), scope ? new Set(scope) : null);
    return { accepted: new Set(resolved.accepted), rejected: [...resolved.rejected, ...overflow] };
  }

  /** The requested ids that are assets of the workspace; malformed ids never reach the database */
  private async assetsOfWorkspace(workspaceId: string, ids: readonly string[]): Promise<{ found: string[] }> {
    const valid = [...new Set(ids)].filter((id) => isUUID(id));
    if (valid.length === 0) return { found: [] };
    const rows = await this.assets.assetRepo.find({
      where: { id: In(valid), workspaceId },
      select: { id: true },
    });
    return { found: rows.map((r) => r.id) };
  }

  /**
   * Assets coverage is measured against: the frozen scope, else every enabled
   * asset of the workspace. Given `among` (the assets the task anchored to) it
   * counts those inside that same set, so the ratio's numerator and
   * denominator never come from different sets.
   */
  private async assetsInScope(task: ExplorationTask, among?: readonly string[]): Promise<number> {
    const scope = task.scopeAssetIds;
    const where = scope === null ? { workspaceId: task.workspaceId, isEnabled: true } : { workspaceId: task.workspaceId };
    let ids: readonly string[] | undefined = scope ?? undefined;
    if (among) {
      const inScope = scope ? new Set(scope) : null;
      ids = inScope ? among.filter((id) => inScope.has(id)) : among;
    }
    if (!ids) return this.assets.assetRepo.count({ where });
    let total = 0;
    for (let from = 0; from < ids.length; from += ASSET_COUNT_CHUNK) {
      total += await this.assets.assetRepo.count({ where: { ...where, id: In(ids.slice(from, from + ASSET_COUNT_CHUNK)) } });
    }
    return total;
  }

  /**
   * Events of the aggregate, after the commit. Several graph changes collapse
   * into one, emitted last so listeners see the specific event first.
   */
  private publish(task: ExplorationTask): void {
    const pulled = task.pullEvents();
    const changes = pulled.filter((e) => e.type === 'ExplorationGraphChanged');
    for (const event of pulled) {
      if (event.type !== 'ExplorationGraphChanged') this.emit(event.type, task.id, task.workspaceId, event.data);
    }
    const last = changes.at(-1);
    if (last) this.emit(last.type, task.id, task.workspaceId, last.data);
  }

  /** A listener must never fail a write that is already committed */
  private emit(
    type: DomainEvent['type'],
    taskId: string,
    workspaceId: string,
    data?: Record<string, unknown>,
  ): void {
    const payload: ExplorationEventPayload = { type, taskId, workspaceId, data };
    try {
      this.events.emit(EXPLORATION_EVENTS[type], payload);
    } catch (error) {
      this.logger.warn(`Listener of ${type} for exploration ${taskId} failed: ${String(error)}`);
    }
  }
}

/** A number that is finite, else the default (NaN and Infinity are not a page or a limit) */
function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function verdictOf(value: unknown): ProofNode['evidenceVerdict'] {
  return value === 'evidence_checked' || value === 'unverified' || value === 'output_expired' ? value : null;
}

function viewOf(task: ExplorationTask): TaskView {
  return {
    id: task.id,
    conversationId: task.conversationId,
    workspaceId: task.workspaceId,
    createdBy: task.createdBy,
    status: task.status,
    endReason: task.endReason,
    goal: task.goal.title,
    graphVersion: task.graphVersion,
    scopeAssetIds: task.scopeAssetIds,
  };
}

function briefOf(node: GraphNode): { id: string; kind: NodeKind; title: string } {
  return { id: node.id, kind: node.kind, title: node.title };
}
