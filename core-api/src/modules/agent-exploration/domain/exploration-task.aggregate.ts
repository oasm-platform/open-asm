import { randomUUID } from 'node:crypto';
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
}

export interface GraphEdge {
  fromId: string;
  toId: string;
  kind: EdgeKind;
}

export type AddedIntent = GraphNode & { lineageFallback: boolean };

/** One autonomous run toward a goal; owns its nodes and edges. */
export class ExplorationTask {
  status: TaskStatus = 'running';
  endReason: string | null = null;
  graphVersion = 0;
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
  }): ExplorationTask {
    const task = new ExplorationTask(
      input.id ?? randomUUID(),
      input.conversationId,
      input.workspaceId,
      input.createdBy,
    );
    task.nodes.push({ id: randomUUID(), taskId: task.id, kind: 'goal', title: input.goal, actor: 'system', status: null });
    task.record('ExplorationStarted');
    return task;
  }

  get goal(): GraphNode {
    return this.nodes.find((n) => n.kind === 'goal') as GraphNode;
  }

  pullEvents(): DomainEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  addIntent(actor: ActorKind, input: { title: string; parentIds: string[] }): AddedIntent {
    this.assertRunning();
    if (actor !== 'planner') throw new Error('Only the planner can create intents');
    if (this.nodes.filter((n) => n.kind === 'intent').length >= MAX_INTENTS) {
      throw new Error('Intent limit reached');
    }
    const { parents, lineageFallback } = resolveParents(this.id, input.parentIds, this.nodes, this.goal.id);
    const node = this.push({ kind: 'intent', title: input.title, actor, status: 'open' });
    for (const parent of parents) this.edges.push({ fromId: parent, toId: node.id, kind: 'spawns' });
    this.record('IntentDispatched', { intentId: node.id });
    return { ...node, lineageFallback };
  }

  claimIntent(intentId: string): GraphNode {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status !== 'open') throw new Error('Intent is not open');
    intent.status = 'claimed';
    this.bump();
    this.record('IntentClaimed', { intentId });
    return intent;
  }

  addFact(intentId: string, input: { title: string }): GraphNode {
    return this.fromClaimed(intentId, 'fact', 'yields', input.title);
  }

  addFinding(intentId: string, input: { title: string; vulnerabilityId?: string }): GraphNode {
    return this.fromClaimed(intentId, 'finding', 'proves', input.title, input.vulnerabilityId);
  }

  /** Hints are context for the planner; they are accepted after the end too. */
  addHint(input: { title: string }): GraphNode {
    const node = this.push({ kind: 'hint', title: input.title, actor: 'operator', status: null });
    if (this.status === 'running') this.bump();
    return node;
  }

  end(status: Exclude<TaskStatus, 'running'>, reason: string): void {
    this.assertRunning();
    this.status = status;
    this.endReason = reason;
    this.record('ExplorationEnded', { status, reason });
  }

  private fromClaimed(
    intentId: string,
    kind: 'fact' | 'finding',
    edge: EdgeKind,
    title: string,
    vulnerabilityId?: string,
  ): GraphNode {
    this.assertRunning();
    const intent = this.intent(intentId);
    if (intent.status !== 'claimed') throw new Error('Intent must be claimed');
    this.guardSize();
    const node = this.push({ kind, title, actor: 'worker', status: null, vulnerabilityId });
    this.edges.push({ fromId: intentId, toId: node.id, kind: edge });
    return node;
  }

  private intent(id: string): GraphNode {
    const node = this.nodes.find((n) => n.id === id && n.kind === 'intent');
    if (!node) throw new Error('Intent not found');
    return node;
  }

  private push(input: Omit<GraphNode, 'id' | 'taskId'>): GraphNode {
    this.guardSize();
    const node: GraphNode = { id: randomUUID(), taskId: this.id, ...input };
    this.nodes.push(node);
    if (input.kind !== 'hint') this.bump();
    return node;
  }

  private guardSize(): void {
    if (this.nodes.length >= MAX_NODES) throw new Error('Node limit reached');
  }

  private bump(): void {
    this.graphVersion += 1;
    this.record('ExplorationGraphChanged', { version: this.graphVersion });
  }

  private record(type: DomainEvent['type'], data?: Record<string, unknown>): void {
    this.events.push({ type, taskId: this.id, data });
  }

  private assertRunning(): void {
    if (this.status !== 'running') throw new Error('The exploration has ended');
  }
}
