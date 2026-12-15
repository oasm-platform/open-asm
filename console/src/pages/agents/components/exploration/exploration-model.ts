import type {
  ExplorationCoverageCellDto,
  ExplorationCoverageMatrixDto,
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';

/**
 * Layout of the graph view: a node's card and the room around it. The graph
 * reads left to right like a node editor, and is spaced loosely: wide gaps
 * between columns leave the edges room to curve, and the gap inside a column
 * keeps neighbouring cards apart.
 */
export const GRAPH_NODE_WIDTH = 248;
export const GRAPH_NODE_HEIGHT = 76;
const GAP_X = 128;
const GAP_Y = 32;
/** Passes of the crossing-reduction sweep (down, then up, per pass) */
const SWEEPS = 4;

/** Statuses after which an exploration no longer runs */
const ENDED_STATUSES = new Set<string>([
  'proven',
  'exhausted',
  'stopped',
  'failed',
]);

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
export const COVERAGE_STATUSES: ReadonlyArray<
  ExplorationCoverageCellDto['status']
> = ['running', 'done', 'partial', 'blocked', 'not_run'];

/** How many cells of the matrix are in each status, over the rows loaded */
export function coverageCellCounts(
  rows: ExplorationCoverageMatrixDto['rows'],
): Record<ExplorationCoverageCellDto['status'], number> {
  const counts = { not_run: 0, running: 0, done: 0, partial: 0, blocked: 0 };
  for (const row of rows)
    for (const cell of row.cells) counts[cell.status] += 1;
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
 * Layers the graph left to right: a node sits one column right of its deepest
 * parent, so every edge points right. Inside a column the order is swept back
 * and forth by the mean position of the neighbours on the side just placed
 * (the usual way to cut edge crossings), so a branch stays together and its
 * edges run side by side. Columns are centred on the tallest one. Edges run
 * from older to newer nodes, so there are no cycles; one that still loops is
 * ignored after the first visit. Nodes with no edge at all sit in the first
 * column, in the order they came.
 */
export function layoutGraph(
  nodes: readonly ExplorationGraphNodeDto[],
  edges: readonly ExplorationGraphEdgeDto[],
): { positioned: PositionedNode[]; width: number; height: number } {
  const known = new Set(nodes.map((n) => n.id));
  const children = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const edge of edges) {
    if (!known.has(edge.fromId) || !known.has(edge.toId)) continue;
    const list = children.get(edge.fromId);
    if (list) list.push(edge.toId);
    else children.set(edge.fromId, [edge.toId]);
    const up = parents.get(edge.toId);
    if (up) up.push(edge.fromId);
    else parents.set(edge.toId, [edge.fromId]);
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

  const columns = new Map<number, ExplorationGraphNodeDto[]>();
  for (const node of nodes) {
    const column = depth.get(node.id) ?? 0;
    const list = columns.get(column);
    if (list) list.push(node);
    else columns.set(column, [node]);
  }
  const order = [...columns.keys()].sort((a, b) => a - b);

  // Crossing reduction: order each column by the mean slot of its neighbours
  const slot = new Map<string, number>();
  for (const column of order) {
    (columns.get(column) as ExplorationGraphNodeDto[]).forEach((n, i) =>
      slot.set(n.id, i),
    );
  }
  const sweep = (column: number, side: Map<string, string[]>) => {
    const list = columns.get(column) as ExplorationGraphNodeDto[];
    const arrival = new Map(list.map((n, index) => [n.id, index]));
    const want = (id: string): number => {
      const slots = (side.get(id) ?? [])
        .map((other) => slot.get(other))
        .filter((v): v is number => v !== undefined);
      // No neighbour on that side: keep where it is
      return slots.length > 0
        ? slots.reduce((a, b) => a + b, 0) / slots.length
        : (slot.get(id) ?? arrival.get(id) ?? 0);
    };
    list.sort(
      (a, b) =>
        want(a.id) - want(b.id) ||
        (arrival.get(a.id) ?? 0) - (arrival.get(b.id) ?? 0),
    );
    list.forEach((n, i) => slot.set(n.id, i));
  };
  for (let pass = 0; pass < SWEEPS; pass++) {
    for (const column of order.slice(1)) sweep(column, parents);
    for (const column of [...order].reverse().slice(1)) sweep(column, children);
  }

  const step = GRAPH_NODE_HEIGHT + GAP_Y;
  const tallest = Math.max(
    1,
    ...order.map((c) => (columns.get(c) as unknown[]).length),
  );
  const height = tallest * GRAPH_NODE_HEIGHT + (tallest - 1) * GAP_Y;
  const positioned: PositionedNode[] = [];
  for (const column of order) {
    const list = columns.get(column) as ExplorationGraphNodeDto[];
    const x = column * (GRAPH_NODE_WIDTH + GAP_X);
    // A short column is centred on the tallest one
    const top = (height - ((list.length - 1) * step + GRAPH_NODE_HEIGHT)) / 2;
    list.forEach((node, row) =>
      positioned.push({ node, x, y: top + row * step }),
    );
  }
  const last = order.length > 0 ? order[order.length - 1] : 0;
  const width = (last + 1) * GRAPH_NODE_WIDTH + last * GAP_X;
  return { positioned, width, height };
}
