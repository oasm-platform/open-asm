import { randomUUID } from 'node:crypto';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import {
  DEFAULT_BUDGET,
  DEFAULT_MAX_WORKERS,
  type ExplorationBudget,
  type ExplorationUsage,
} from './budget';
import { resolveParents } from './lineage';
import type { ActorKind, EdgeKind, IntentStatus, NodeKind, TaskStatus } from './node-kind';

export const MAX_NODES = 2_000;
export const MAX_INTENTS = 300;

export interface DomainEvent {
  type:
    | 'ExplorationStarted'
    | 'ExplorationGraphChanged'
    | 'IntentDispatched'
    | 'IntentClaimed'
    | 'IntentEnded'
    | 'ExplorationEnded';
  taskId: string;
  data?: Record<string, unknown>;
}

export interface GraphNode {
  id: string;
  taskId: string;
  kind: NodeKind;
  title: string;
  actor: ActorKind;
  status: IntentStatus | null;
  vulnerabilityId?: string;
  summary?: string;
  data?: Record<string, unknown>;
  subagentId?: string | null;
  claimedBy?: string | null;
  claimedAt?: Date | null;
  attempts?: number;
  /** Optimistic version of the persisted row (intents only change after creation) */
  version?: number;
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

export type AddedIntent = GraphNode & { lineageFallback: boolean };

export type PlannerTodo = Record<string, unknown>;

/** Everything persisted about a task; the shape `restore` rebuilds it from */
export interface ExplorationTaskSnapshot {
  id: string;
  conversationId: string;
  workspaceId: string;
  createdBy: string;
  status: TaskStatus;
  endReason: string | null;
  graphVersion: number;
  lastPlannedVersion: number;
  plannerTodos: PlannerTodo[];
  budget: ExplorationBudget;
  usage: ExplorationUsage;
  maxWorkers: number;
  version: number;
  startedAt: Date;
  endedAt: Date | null;
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
}

/** One autonomous run toward a goal; owns its nodes and edges. */
export class ExplorationTask {
  status: TaskStatus = 'running';
  endReason: string | null = null;
  graphVersion = 0;
  /** The graphVersion the planner last looked at; equal means nothing new to plan */
  lastPlannedVersion = 0;
  plannerTodos: PlannerTodo[] = [];
  budget: ExplorationBudget = { ...DEFAULT_BUDGET };
  usage: ExplorationUsage = {};
  maxWorkers = DEFAULT_MAX_WORKERS;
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
    task.lastPlannedVersion = snapshot.lastPlannedVersion;
    task.plannerTodos = snapshot.plannerTodos;
    task.budget = snapshot.budget;
    task.usage = snapshot.usage;
    task.maxWorkers = snapshot.maxWorkers;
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

  addIntent(
    actor: ActorKind,
    input: NodeContent & { parentIds: string[] },
  ): AddedIntent {
    this.assertRunning();
    if (actor !== 'planner') throw new ForbiddenError('Only the planner can create intents');
    if (this.nodes.filter((n) => n.kind === 'intent').length >= MAX_INTENTS) {
      throw new ConflictError('Intent limit reached');
    }
    const { parents, lineageFallback } = resolveParents(this.id, input.parentIds, this.nodes, this.goal.id);
    const node = this.push({
      kind: 'intent',
      title: input.title,
      summary: input.summary,
      data: input.data,
      actor,
      status: 'open',
      attempts: 0,
      version: 1,
    });
    for (const parent of parents) this.edges.push({ fromId: parent, toId: node.id, kind: 'spawns' });
    this.record('IntentDispatched', { intentId: node.id });
    return { ...node, lineageFallback };
  }

  claimIntent(intentId: string, claimedBy?: string): GraphNode {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status !== 'open') throw new ConflictError('Intent is not open');
    intent.status = 'claimed';
    intent.claimedBy = claimedBy ?? null;
    intent.claimedAt = new Date();
    intent.attempts = (intent.attempts ?? 0) + 1;
    this.bump();
    this.record('IntentClaimed', { intentId });
    return intent;
  }

  /**
   * A claimed intent whose worker is gone before it started returns to the
   * frontier, or fails once it ran out of attempts. Only a failure is news
   * to the planner.
   */
  releaseClaim(intentId: string, outcome: 'open' | 'failed'): GraphNode {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status !== 'claimed') throw new ConflictError('Intent must be claimed');
    intent.status = outcome;
    intent.subagentId = null;
    if (outcome === 'open') {
      intent.claimedBy = null;
      intent.claimedAt = null;
    } else {
      this.bump();
      this.record('IntentEnded', { intentId, status: outcome });
    }
    return intent;
  }

  /** Remembers which subagent run serves a claimed intent; not news to the planner */
  attachSubagent(intentId: string, subagentId: string): GraphNode {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status !== 'claimed') throw new ConflictError('Intent must be claimed');
    intent.subagentId = subagentId;
    return intent;
  }

  /**
   * The end of an intent: its worker finished (`done`), failed, or the planner
   * or the operator called it off (`cancelled`, also from `open`). Ending one
   * that already ended is a no-op, so a late or repeated report changes nothing.
   */
  endIntent(
    intentId: string,
    status: 'done' | 'failed' | 'cancelled',
  ): { node: GraphNode; changed: boolean } {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status === 'done' || intent.status === 'failed' || intent.status === 'cancelled') {
      return { node: intent, changed: false };
    }
    if (status !== 'cancelled' && intent.status !== 'claimed') {
      throw new ConflictError('Intent must be claimed');
    }
    intent.status = status;
    this.bump();
    this.record('IntentEnded', { intentId, status });
    return { node: intent, changed: true };
  }

  /**
   * Calls off every open or claimed intent (the task is ending). Returns the
   * subagent runs that served the claimed ones, for the caller to cancel.
   */
  cancelActiveIntents(): string[] {
    const subagentIds: string[] = [];
    let changed = false;
    for (const node of this.nodes) {
      if (node.kind !== 'intent' || (node.status !== 'open' && node.status !== 'claimed')) continue;
      if (node.subagentId) subagentIds.push(node.subagentId);
      node.status = 'cancelled';
      changed = true;
      this.record('IntentEnded', { intentId: node.id, status: 'cancelled' });
    }
    if (changed) this.bump();
    return subagentIds;
  }

  /** The planner has looked at this graph version; nothing new means nothing to plan */
  markPlanned(version: number): void {
    if (this.status !== 'running') return;
    this.lastPlannedVersion = Math.max(this.lastPlannedVersion, Math.min(version, this.graphVersion));
  }

  /**
   * Adds to the task's usage. Also after the end: the round that proved the
   * goal and the workers still settling were paid for all the same.
   */
  recordUsage(delta: ExplorationUsage): void {
    const next: ExplorationUsage = { ...this.usage };
    for (const key of ['tokens', 'turns', 'plannerRounds', 'plannerFailures'] as const) {
      const add = delta[key];
      if (typeof add === 'number' && Number.isFinite(add) && add > 0) next[key] = (next[key] ?? 0) + Math.floor(add);
    }
    this.usage = next;
  }

  /** Resets a run of consecutive planner failures */
  clearPlannerFailures(): void {
    if (this.status !== 'running' || !this.usage.plannerFailures) return;
    this.usage = { ...this.usage, plannerFailures: 0 };
  }

  setPlannerTodos(todos: PlannerTodo[]): void {
    this.assertRunning();
    this.plannerTodos = todos;
  }

  addFact(intentId: string, input: NodeContent): GraphNode {
    return this.fromClaimed(intentId, 'fact', 'yields', input);
  }

  addFinding(
    intentId: string,
    input: NodeContent & { vulnerabilityId?: string },
  ): GraphNode {
    return this.fromClaimed(intentId, 'finding', 'proves', input, input.vulnerabilityId);
  }

  /** Hints are context for the planner; they are accepted after the end too. */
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

  private fromClaimed(
    intentId: string,
    kind: 'fact' | 'finding',
    edge: EdgeKind,
    content: NodeContent,
    vulnerabilityId?: string,
  ): GraphNode {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status !== 'claimed') throw new ConflictError('Intent must be claimed');
    this.guardSize();
    const node = this.push({
      kind,
      title: content.title,
      summary: content.summary,
      data: content.data,
      actor: 'worker',
      status: null,
      vulnerabilityId,
    });
    this.edges.push({ fromId: intentId, toId: node.id, kind: edge });
    return node;
  }

  private intent(id: string): GraphNode {
    const node = this.nodes.find((n) => n.id === id && n.kind === 'intent');
    if (!node) throw new NotFoundError('Intent not found');
    return node;
  }

  private push(input: Omit<GraphNode, 'id' | 'taskId'>): GraphNode {
    this.guardSize();
    const node: GraphNode = {
      id: randomUUID(),
      taskId: this.id,
      createdAt: new Date(),
      ...input,
    };
    this.nodes.push(node);
    if (input.kind !== 'hint') this.bump();
    return node;
  }

  private guardSize(): void {
    if (this.nodes.length >= MAX_NODES) throw new ConflictError('Node limit reached');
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
