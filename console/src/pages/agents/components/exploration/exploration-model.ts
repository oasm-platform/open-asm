import type {
  ExplorationCoverageCellDto,
  ExplorationCoverageMatrixDto,
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';

/** Layout of the graph view: a node's box and the gaps between boxes */
export const GRAPH_NODE_WIDTH = 188;
export const GRAPH_NODE_HEIGHT = 64;
const GAP_X = 20;
const GAP_Y = 44;

/** Statuses after which an exploration no longer runs */
const ENDED_STATUSES = new Set<string>(['proven', 'exhausted', 'stopped', 'failed']);

export const isExplorationRunning = (
  task: Pick<ExplorationTaskDto, 'status'> | null | undefined,
): boolean => !!task && !ENDED_STATUSES.has(task.status);

/**
 * Hint nodes by who wrote them: what the operator told the run, and the open
 * questions a subagent left for the next one (a worker or the system wrote it).
 */
export function splitHints(nodes: readonly ExplorationGraphNodeDto[]): {
  operator: ExplorationGraphNodeDto[];
  subagent: ExplorationGraphNodeDto[];
} {
  const operator: ExplorationGraphNodeDto[] = [];
  const subagent: ExplorationGraphNodeDto[] = [];
  for (const node of nodes) {
    if (node.kind !== 'hint') continue;
    (node.actor === 'operator' ? operator : subagent).push(node);
  }
  return { operator, subagent };
}

/** The order the matrix legend and its counts list the cell statuses in */
export const COVERAGE_STATUSES: ReadonlyArray<ExplorationCoverageCellDto['status']> = [
  'running',
  'done',
  'partial',
  'blocked',
  'not_run',
];

/** How many cells of the matrix are in each status, over the rows loaded */
export function coverageCellCounts(
  rows: ExplorationCoverageMatrixDto['rows'],
): Record<ExplorationCoverageCellDto['status'], number> {
  const counts = { not_run: 0, running: 0, done: 0, partial: 0, blocked: 0 };
  for (const row of rows) for (const cell of row.cells) counts[cell.status] += 1;
  return counts;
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
