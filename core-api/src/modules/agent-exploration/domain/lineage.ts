import type { NodeKind } from './node-kind';

export interface LineageNode {
  id: string;
  kind: NodeKind;
  taskId: string;
}

export interface ResolvedParents {
  parents: string[];
  /** True when a parent was missing or invalid and the goal stands in for it */
  lineageFallback: boolean;
}

const PARENT_KINDS: ReadonlySet<NodeKind> = new Set(['fact', 'finding']);

/**
 * Parents of a new intent must be existing facts or findings of the same
 * task. Anything else is dropped; with none left the goal is the parent, so
 * every intent traces back to the task root.
 */
export function resolveParents(
  taskId: string,
  requested: readonly string[],
  nodes: readonly LineageNode[],
  goalId: string,
): ResolvedParents {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const unique = [...new Set(requested)];
  const valid = unique.filter((id) => {
    const node = byId.get(id);
    return node !== undefined && node.taskId === taskId && PARENT_KINDS.has(node.kind);
  });
  if (valid.length === 0) return { parents: [goalId], lineageFallback: true };
  return { parents: valid, lineageFallback: valid.length !== unique.length };
}
