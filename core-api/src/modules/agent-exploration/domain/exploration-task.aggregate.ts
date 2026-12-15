import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import { candidateRaisers } from './candidate-raisers';
import { resolveParents } from './lineage';
import type { ActorKind, CandidateStatus, EdgeKind, NodeKind, TaskStatus } from './node-kind';
import { candidateSignature, factSignature } from './signature';
import type { RunLinks, SubagentResultInput, VerdictContent } from './subagent-result';

/** Length of a node title (the column) */
export const NODE_TITLE_MAX = 500;
const RESULT_TITLE_MAX = 200;

export interface DomainEvent {
  type: 'ExplorationStarted' | 'ExplorationGraphChanged' | 'ExplorationEnded';
  taskId: string;
  data?: Record<string, unknown>;
}

export interface GraphNode {
  id: string;
  taskId: string;
  kind: NodeKind;
  title: string;
  actor: ActorKind;
  /** Candidates only */
  status: CandidateStatus | null;
  vulnerabilityId?: string;
  summary?: string;
  data?: Record<string, unknown>;
  /** The subagent run that wrote the node; absent for the goal and operator hints */
  subagentId?: string | null;
  createdAt?: Date;
}

/** What a writer may attach to a node besides its title */
export interface NodeContent {
  title: string;
  summary?: string;
  data?: Record<string, unknown>;
}

export interface GraphEdge {
  fromId: string;
  toId: string;
  kind: EdgeKind;
}

export type EvidenceVerdict = 'evidence_checked' | 'unverified' | 'output_expired';

/** A node a write added, with the assets it should be anchored to */
export interface CreatedNode {
  id: string;
  kind: NodeKind;
  title: string;
  assetIds: string[];
}

export interface RecordedRun {
  /** False when the task ended or the run already has its Result: nothing was written */
  changed: boolean;
  resultNodeId: string | null;
  /** A requested parent was missing or invalid, so the goal stands in */
  lineageFallback: boolean;
  created: CreatedNode[];
  /** Facts and candidates that matched a node already in the graph */
  duplicates: Array<{ kind: 'fact' | 'candidate'; existingId: string }>;
  /** Every candidate of the run, new or matched */
  candidates: Array<{ id: string; title: string; duplicate: boolean }>;
}

export interface AppliedVerdict {
  changed: boolean;
  candidate: GraphNode;
  /** The fact that carries the verdict, when one was written */
  verdictNode: GraphNode | null;
}

export interface AddedFinding {
  changed: boolean;
  node: GraphNode | null;
  lineageFallback: boolean;
  /** Candidates this finding confirmed because a different run proved them */
  confirmedCandidateIds: string[];
  /** Parent candidates that were already ruled out: the finding is linked to them but they stay closed */
  ruledOutCandidateIds: string[];
}

/** Everything persisted about a task; the shape `restore` rebuilds it from */
export interface ExplorationTaskSnapshot {
  id: string;
  conversationId: string;
  workspaceId: string;
  createdBy: string;
  status: TaskStatus;
  endReason: string | null;
  graphVersion: number;
  version: number;
  startedAt: Date;
  endedAt: Date | null;
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
}

const unchangedRun = (): RecordedRun => ({
  changed: false,
  resultNodeId: null,
  lineageFallback: false,
  created: [],
  duplicates: [],
  candidates: [],
});

/** One autonomous run toward a goal; owns its nodes and edges. */
export class ExplorationTask {
  status: TaskStatus = 'running';
  endReason: string | null = null;
  graphVersion = 0;
  /** Optimistic version of the persisted row; 0 until the first save */
  version = 0;
  startedAt = new Date();
  endedAt: Date | null = null;
  readonly nodes: GraphNode[] = [];
  readonly edges: GraphEdge[] = [];
  private events: DomainEvent[] = [];

  private constructor(
    readonly id: string,
    readonly conversationId: string,
    readonly workspaceId: string,
    readonly createdBy: string,
  ) {}

  static start(input: {
    id?: string;
    conversationId: string;
    workspaceId: string;
    createdBy: string;
    goal: string;
    /** Assets the run may anchor to; absent means the whole workspace */
    scopeAssetIds?: string[];
  }): ExplorationTask {
    const task = new ExplorationTask(
      input.id ?? randomUUID(),
      input.conversationId,
      input.workspaceId,
      input.createdBy,
    );
    task.nodes.push({
      id: randomUUID(),
      taskId: task.id,
      kind: 'goal',
      title: input.goal,
      actor: 'system',
      status: null,
      data: input.scopeAssetIds ? { scopeAssetIds: [...input.scopeAssetIds] } : {},
      createdAt: new Date(),
    });
    task.record('ExplorationStarted');
    return task;
  }

  /** Rebuilds a persisted task; records no events */
  static restore(snapshot: ExplorationTaskSnapshot): ExplorationTask {
    const task = new ExplorationTask(
      snapshot.id,
      snapshot.conversationId,
      snapshot.workspaceId,
      snapshot.createdBy,
    );
    task.status = snapshot.status;
    task.endReason = snapshot.endReason;
    task.graphVersion = snapshot.graphVersion;
    task.version = snapshot.version;
    task.startedAt = snapshot.startedAt;
    task.endedAt = snapshot.endedAt;
    task.nodes.push(...snapshot.nodes);
    task.edges.push(...snapshot.edges);
    return task;
  }

  get goal(): GraphNode {
    return this.nodes.find((n) => n.kind === 'goal') as GraphNode;
  }

  /** Assets frozen into the goal at start; null means the whole workspace */
  get scopeAssetIds(): string[] | null {
    const scope = this.goal.data?.scopeAssetIds;
    return Array.isArray(scope) ? (scope as string[]) : null;
  }

  pullEvents(): DomainEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  /**
   * Writes what a finished subagent run handed back: one Result fact for the
   * run, its facts and candidates (a signature already in the graph is not
   * written twice) and its open questions as worker hints. A run has one
   * Result, so a repeat is a no-op, and so is a task that has ended.
   */
  recordRunResult(subagentId: string, result: SubagentResultInput, links: RunLinks): RecordedRun {
    if (this.status !== 'running' || this.resultNodeOf(subagentId)) return unchangedRun();

    const { parents, lineageFallback } = resolveParents(
      this.id,
      links.parentNodeIds,
      this.nodes,
      this.goal.id,
    );
    const created: CreatedNode[] = [];
    const duplicates: RecordedRun['duplicates'] = [];
    const candidates: RecordedRun['candidates'] = [];

    const firstLine = result.summary.split('\n').find((line) => line.trim())?.trim();
    const run = this.push({
      kind: 'fact',
      title: firstLine ? firstLine.slice(0, RESULT_TITLE_MAX) : `Run ${result.outcome}`,
      summary: result.summary,
      data: {
        result: true,
        outcome: result.outcome,
        ...(result.specialist ? { specialist: result.specialist } : {}),
        ...(result.objective ? { objective: result.objective } : {}),
      },
      actor: 'worker',
      status: null,
      subagentId,
    });
    created.push({ id: run.id, kind: 'fact', title: run.title, assetIds: [] });
    for (const parent of parents) this.link(parent, run.id, 'derived_from');
    for (const upstreamId of new Set(links.upstreamSubagentIds)) {
      const upstream = upstreamId === subagentId ? undefined : this.resultNodeOf(upstreamId);
      if (upstream) this.link(upstream.id, run.id, 'derived_from');
    }

    const bySignature = new Map<string, GraphNode>();
    for (const node of this.nodes) {
      const signature = node.data?.signature;
      if ((node.kind === 'fact' || node.kind === 'candidate') && typeof signature === 'string') {
        bySignature.set(signature, node);
      }
    }

    for (const fact of result.facts) {
      const signature = factSignature(fact);
      const existing = bySignature.get(signature);
      if (existing) {
        duplicates.push({ kind: 'fact', existingId: existing.id });
        continue;
      }
      const key = fact.key?.trim();
      const node = this.push({
        kind: 'fact',
        title: fact.value.slice(0, NODE_TITLE_MAX),
        summary: fact.value.length > NODE_TITLE_MAX ? fact.value : undefined,
        data: { signature, ...(key ? { key } : {}), source: 'submit_result' },
        actor: 'worker',
        status: null,
        subagentId,
      });
      bySignature.set(signature, node);
      this.link(run.id, node.id, 'yields');
      created.push({ id: node.id, kind: 'fact', title: node.title, assetIds: fact.assetIds ?? [] });
    }

    for (const candidate of result.candidates) {
      const signature = candidateSignature({
        assetIds: candidate.assetIds ?? [],
        class: candidate.class,
        title: candidate.title,
        location: candidate.location,
      });
      const existing = bySignature.get(signature);
      if (existing) {
        duplicates.push({ kind: 'candidate', existingId: existing.id });
        candidates.push({ id: existing.id, title: existing.title, duplicate: true });
        // The only trace of the repeat, and what makes this run a raiser (see `candidateRaisers`)
        this.link(run.id, existing.id, 'derived_from');
        continue;
      }
      const node = this.push({
        kind: 'candidate',
        title: candidate.title,
        summary: candidate.evidence,
        data: {
          signature,
          ...(candidate.severity ? { severity: candidate.severity } : {}),
          ...(candidate.class ? { class: candidate.class } : {}),
          ...(candidate.location ? { location: candidate.location } : {}),
          ...(candidate.replay ? { replay: candidate.replay } : {}),
          ...(candidate.toolCallIds?.length ? { toolCallIds: candidate.toolCallIds } : {}),
        },
        actor: 'worker',
        status: 'open',
        subagentId,
      });
      bySignature.set(signature, node);
      this.link(run.id, node.id, 'yields');
      candidates.push({ id: node.id, title: node.title, duplicate: false });
      created.push({ id: node.id, kind: 'candidate', title: node.title, assetIds: candidate.assetIds ?? [] });
    }

    for (const question of result.openQuestions) {
      const node = this.push({
        kind: 'hint',
        title: question.slice(0, NODE_TITLE_MAX),
        summary: question.length > NODE_TITLE_MAX ? question : undefined,
        data: { source: 'open_question' },
        actor: 'worker',
        status: null,
        subagentId,
      });
      this.link(run.id, node.id, 'yields');
      created.push({ id: node.id, kind: 'hint', title: node.title, assetIds: [] });
    }

    this.bump();
    return {
      changed: true,
      resultNodeId: run.id,
      lineageFallback: links.parentNodeIds.length > 0 && lineageFallback,
      created,
      duplicates,
      candidates,
    };
  }

  /**
   * A verifier's conclusion about a candidate. Only a run that did not raise it
   * may judge it (the run that wrote it, and every run that reported it again,
   * are raisers: see `candidateRaisers`); an open or confirmed candidate can be judged
   * (a retest re-judges a confirmed one), a ruled-out one is closed. The same
   * run repeating its verdict changes nothing.
   */
  applyVerdict(candidateId: string, verdict: VerdictContent, verifierSubagentId: string): AppliedVerdict {
    const candidate = this.nodes.find((n) => n.id === candidateId && n.kind === 'candidate');
    if (this.status !== 'running') {
      if (!candidate) throw new NotFoundError('Candidate not found');
      return { changed: false, candidate, verdictNode: null };
    }
    if (!candidate) throw new NotFoundError('Candidate not found');
    if (candidateRaisers(this.nodes, this.edges, candidate.id).has(verifierSubagentId)) {
      throw new ConflictError('A candidate cannot be judged by the run that raised it');
    }
    if (this.verdictAlreadyApplied(candidate, verdict.status, verifierSubagentId)) {
      return { changed: false, candidate, verdictNode: null };
    }
    if (candidate.status === 'ruled_out') throw new ConflictError('The candidate is already ruled out');

    const source = this.resultNodeOf(verifierSubagentId);
    const evidence = verdict.evidence;
    const verdictFact = (prefix: string, extra: Record<string, unknown> = {}): GraphNode => {
      const node = this.push({
        kind: 'fact',
        title: `${prefix}: ${candidate.title}`.slice(0, NODE_TITLE_MAX),
        summary: evidence,
        data: { verdict: verdict.status, candidateId: candidate.id, ...extra },
        actor: 'worker',
        status: null,
        subagentId: verifierSubagentId,
      });
      this.link(candidate.id, node.id, 'derived_from');
      if (source) this.link(source.id, node.id, 'yields');
      return node;
    };

    let verdictNode: GraphNode | null = null;
    if (verdict.status === 'confirmed') {
      candidate.status = 'confirmed';
      // The fact keeps the evidence; the verifier's Result vouches for it, and
      // without one the fact carries the edge
      verdictNode = verdictFact('Confirmed');
      this.link((source ?? verdictNode).id, candidate.id, 'verifies');
    } else if (verdict.status === 'ruled_out') {
      candidate.status = 'ruled_out';
      verdictNode = verdictFact('Ruled out', { ruledOut: true });
      this.link((source ?? verdictNode).id, candidate.id, 'verifies');
    } else {
      verdictNode = verdictFact('Inconclusive');
    }
    this.bump();
    return { changed: true, candidate, verdictNode };
  }

  /**
   * A vulnerability a run registered. Written by the proposal hook of any run
   * of the task, with the evidence verdict the review service produced. A
   * candidate parent that a different run raised becomes `confirmed` only when
   * the finding's evidence verdict is `evidence_checked`: proving someone
   * else's candidate is an independent verification, but a claim whose evidence
   * the server did not check (`unverified`, `output_expired`, none) is not
   * proof. The finding is recorded and linked either way. A run that raised
   * the candidate (or reported it again) never confirms it. A repeat of the
   * same run for the same vulnerability changes nothing and answers with the
   * finding already there, unless the repeat is the first whose evidence the
   * server checked (the model fixed a quote and proposed again).
   */
  addFinding(
    subagentId: string,
    content: NodeContent,
    parentIds: string[],
    vulnerabilityId: string | null,
    evidenceVerdict: EvidenceVerdict | null,
  ): AddedFinding {
    if (this.status !== 'running') {
      return { changed: false, node: null, lineageFallback: false, confirmedCandidateIds: [], ruledOutCandidateIds: [] };
    }
    const earlier = vulnerabilityId
      ? this.nodes.filter(
          (n) => n.kind === 'finding' && n.subagentId === subagentId && n.vulnerabilityId === vulnerabilityId,
        )
      : [];
    if (
      earlier.length > 0 &&
      (evidenceVerdict !== 'evidence_checked' || earlier.some((n) => n.data?.evidenceVerdict === 'evidence_checked'))
    ) {
      return {
        changed: false,
        node: earlier[earlier.length - 1],
        lineageFallback: false,
        confirmedCandidateIds: [],
        ruledOutCandidateIds: [],
      };
    }
    const { parents, lineageFallback } = resolveParents(this.id, parentIds, this.nodes, this.goal.id);
    const node = this.push({
      kind: 'finding',
      title: content.title,
      summary: content.summary,
      data: { ...content.data, ...(evidenceVerdict ? { evidenceVerdict } : {}) },
      actor: 'worker',
      status: null,
      vulnerabilityId: vulnerabilityId ?? undefined,
      subagentId,
    });
    if (!evidenceVerdict && node.data) delete node.data.evidenceVerdict;

    const confirmedCandidateIds: string[] = [];
    const ruledOutCandidateIds: string[] = [];
    const evidenceChecked = evidenceVerdict === 'evidence_checked';
    for (const parentId of parents) {
      this.link(parentId, node.id, 'proves');
      const parent = this.nodes.find((n) => n.id === parentId);
      if (parent?.kind !== 'candidate') continue;
      if (parent.status === 'ruled_out') ruledOutCandidateIds.push(parent.id);
      else if (
        evidenceChecked &&
        parent.status === 'open' &&
        !candidateRaisers(this.nodes, this.edges, parent.id).has(subagentId)
      ) {
        parent.status = 'confirmed';
        confirmedCandidateIds.push(parent.id);
      }
    }
    this.bump();
    return {
      changed: true,
      node,
      lineageFallback: parentIds.length > 0 && lineageFallback,
      confirmedCandidateIds,
      ruledOutCandidateIds,
    };
  }

  /** Hints are context for the orchestrator; they are accepted after the end too. */
  addHint(input: NodeContent): GraphNode {
    const node = this.push({
      kind: 'hint',
      title: input.title,
      summary: input.summary,
      data: input.data,
      actor: 'operator',
      status: null,
    });
    if (this.status === 'running') this.bump();
    return node;
  }

  end(status: Exclude<TaskStatus, 'running'>, reason: string): void {
    this.assertRunning();
    this.status = status;
    this.endReason = reason;
    this.endedAt = new Date();
    this.record('ExplorationEnded', { status, reason });
  }

  /** The Result fact of a run, once it was recorded */
  private resultNodeOf(subagentId: string): GraphNode | undefined {
    return this.nodes.find((n) => n.kind === 'fact' && n.data?.result === true && n.subagentId === subagentId);
  }

  private verdictAlreadyApplied(
    candidate: GraphNode,
    status: VerdictContent['status'],
    verifierSubagentId: string,
  ): boolean {
    const byVerifier = (node: GraphNode | undefined) => node?.subagentId === verifierSubagentId;
    if (status === 'confirmed') {
      return (
        candidate.status === 'confirmed' &&
        this.edges.some(
          (e) =>
            e.kind === 'verifies' &&
            e.toId === candidate.id &&
            byVerifier(this.nodes.find((n) => n.id === e.fromId)),
        )
      );
    }
    return this.nodes.some(
      (n) =>
        n.kind === 'fact' &&
        n.subagentId === verifierSubagentId &&
        n.data?.verdict === status &&
        n.data?.candidateId === candidate.id,
    );
  }

  private push(input: Omit<GraphNode, 'id' | 'taskId'>): GraphNode {
    const node: GraphNode = {
      id: randomUUID(),
      taskId: this.id,
      createdAt: new Date(),
      ...input,
    };
    this.nodes.push(node);
    return node;
  }

  /** Adds an edge once; a repeat of the same edge is skipped */
  private link(fromId: string, toId: string, kind: EdgeKind): void {
    if (this.edges.some((e) => e.fromId === fromId && e.toId === toId && e.kind === kind)) return;
    this.edges.push({ fromId, toId, kind });
  }

  private bump(): void {
    this.graphVersion += 1;
    this.record('ExplorationGraphChanged', { version: this.graphVersion });
  }

  private record(type: DomainEvent['type'], data?: Record<string, unknown>): void {
    this.events.push({ type, taskId: this.id, data });
  }

  private assertRunning(): void {
    if (this.status !== 'running') throw new ConflictError('The exploration has ended');
  }
}
