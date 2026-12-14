import type {
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
  ExplorationIntentDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';

/** Layout of the graph view: a node's box and the gaps between boxes */
export const GRAPH_NODE_WIDTH = 188;
export const GRAPH_NODE_HEIGHT = 64;
const GAP_X = 20;
const GAP_Y = 44;

/** Statuses after which an exploration no longer runs */
const ENDED_STATUSES = new Set<string>([
  'proven',
  'exhausted',
  'budget_exhausted',
  'stopped',
  'failed',
]);

export const isExplorationRunning = (
  task: Pick<ExplorationTaskDto, 'status'> | null | undefined,
): boolean => !!task && !ENDED_STATUSES.has(task.status);

export type FrontierGroup = 'open' | 'claimed' | 'done';

/** Failed and cancelled intents sit with the done ones: nothing left to do */
export function frontierGroupOf(status: string): FrontierGroup {
  if (status === 'open') return 'open';
  if (status === 'claimed') return 'claimed';
  return 'done';
}

export function groupIntents(
  intents: readonly ExplorationIntentDto[],
): Record<FrontierGroup, ExplorationIntentDto[]> {
  const groups: Record<FrontierGroup, ExplorationIntentDto[]> = {
    open: [],
    claimed: [],
    done: [],
  };
  for (const intent of intents) groups[frontierGroupOf(intent.status)].push(intent);
  return groups;
}

export interface PlannerTodo {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'dropped';
}

const TODO_STATUSES = new Set(['pending', 'in_progress', 'done', 'dropped']);

/** The planner's checklist is free-form JSON: keep what has a title */
export function parsePlannerTodos(
  raw: ReadonlyArray<Record<string, unknown>> | undefined,
): PlannerTodo[] {
  const todos: PlannerTodo[] = [];
  for (const item of raw ?? []) {
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) continue;
    const status =
      typeof item.status === 'string' && TODO_STATUSES.has(item.status)
        ? (item.status as PlannerTodo['status'])
        : 'pending';
    todos.push({ title, status });
  }
  return todos;
}

export interface BudgetMeter {
  used: number;
  limit: number;
  /** 0 to 100, for the bar */
  percent: number;
}

const meter = (used: number | undefined, limit: number): BudgetMeter => {
  const spent = Math.max(0, used ?? 0);
  return {
    used: spent,
    limit,
    percent: limit > 0 ? Math.min(100, Math.round((spent / limit) * 100)) : 0,
  };
};

/** What the run spent against its budget; the planner rounds are the third bar */
export function budgetMeters(task: ExplorationTaskDto) {
  return {
    tokens: meter(task.usage.tokens, task.budget.taskTokens),
    turns: meter(task.usage.turns, task.budget.taskTurns),
    rounds: meter(task.usage.plannerRounds, task.budget.maxPlannerRounds),
  };
}

/** 12 400 -> 12.4k, so a token count fits a narrow card */
export function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(value);
}

/** The nodes the picked one comes from, itself included, and the edges between them */
export function lineageOf(
  selectedId: string | null,
  edges: readonly ExplorationGraphEdgeDto[],
): { nodeIds: Set<string>; edgeKeys: Set<string> } {
  const nodeIds = new Set<string>();
  const edgeKeys = new Set<string>();
  if (!selectedId) return { nodeIds, edgeKeys };
  const parents = new Map<string, ExplorationGraphEdgeDto[]>();
  for (const edge of edges) {
    const list = parents.get(edge.toId);
    if (list) list.push(edge);
    else parents.set(edge.toId, [edge]);
  }
  const queue = [selectedId];
  nodeIds.add(selectedId);
  while (queue.length > 0) {
    const id = queue.pop() as string;
    for (const edge of parents.get(id) ?? []) {
      edgeKeys.add(edgeKey(edge));
      if (!nodeIds.has(edge.fromId)) {
        nodeIds.add(edge.fromId);
        queue.push(edge.fromId);
      }
    }
  }
  return { nodeIds, edgeKeys };
}

export const edgeKey = (edge: ExplorationGraphEdgeDto): string =>
  `${edge.fromId}>${edge.toId}:${edge.kind}`;

export interface PositionedNode {
  node: ExplorationGraphNodeDto;
  x: number;
  y: number;
}

/**
 * Layers the graph top to bottom: a node sits one row under its deepest
 * parent, so every edge points down. Edges run from older to newer nodes, so
 * there are no cycles; one that still loops is ignored after the first visit.
 * Nodes with no edge at all sit in the first row, in the order they came.
 */
export function layoutGraph(
  nodes: readonly ExplorationGraphNodeDto[],
  edges: readonly ExplorationGraphEdgeDto[],
): { positioned: PositionedNode[]; width: number; height: number } {
  const known = new Set(nodes.map((n) => n.id));
  const children = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const edge of edges) {
    if (!known.has(edge.fromId) || !known.has(edge.toId)) continue;
    const list = children.get(edge.fromId);
    if (list) list.push(edge.toId);
    else children.set(edge.fromId, [edge.toId]);
    incoming.set(edge.toId, (incoming.get(edge.toId) ?? 0) + 1);
  }

  // Kahn's order, so a node is placed after all of its parents
  const depth = new Map<string, number>();
  const pending = new Map(incoming);
  const ready = nodes.filter((n) => !incoming.has(n.id)).map((n) => n.id);
  for (const id of ready) depth.set(id, 0);
  while (ready.length > 0) {
    const id = ready.shift() as string;
    const base = depth.get(id) ?? 0;
    for (const child of children.get(id) ?? []) {
      depth.set(child, Math.max(depth.get(child) ?? 0, base + 1));
      const left = (pending.get(child) ?? 1) - 1;
      pending.set(child, left);
      if (left === 0) ready.push(child);
    }
  }

  const rows = new Map<number, ExplorationGraphNodeDto[]>();
  for (const node of nodes) {
    const row = depth.get(node.id) ?? 0;
    const list = rows.get(row);
    if (list) list.push(node);
    else rows.set(row, [node]);
  }
  const widest = Math.max(1, ...[...rows.values()].map((r) => r.length));
  const width = widest * GRAPH_NODE_WIDTH + (widest - 1) * GAP_X;
  const positioned: PositionedNode[] = [];
  let height = 0;
  for (const [row, list] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    const rowWidth = list.length * GRAPH_NODE_WIDTH + (list.length - 1) * GAP_X;
    const left = (width - rowWidth) / 2;
    const y = row * (GRAPH_NODE_HEIGHT + GAP_Y);
    list.forEach((node, index) => {
      positioned.push({ node, x: left + index * (GRAPH_NODE_WIDTH + GAP_X), y });
    });
    height = Math.max(height, y + GRAPH_NODE_HEIGHT);
  }
  return { positioned, width, height };
}
