import type { NodeKind } from './node-kind';

/** True when following edges backwards from `nodeId` reaches the goal */
export function reachesGoal(
  edges: ReadonlyArray<{ fromId: string; toId: string }>,
  nodeId: string,
  goalId: string,
): boolean {
  const parents = new Map<string, string[]>();
  for (const edge of edges) parents.set(edge.toId, [...(parents.get(edge.toId) ?? []), edge.fromId]);
  const seen = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (id === goalId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(parents.get(id) ?? []));
  }
  return false;
}

export interface ProofNode {
  id: string;
  kind: NodeKind;
  taskId: string;
  evidenceVerdict: 'evidence_checked' | 'unverified' | 'output_expired' | null;
  /** The lineage of the node reaches the goal */
  reachesGoal: boolean;
}

export type ProofResult = { ok: true } | { ok: false; reason: string };

/**
 * A goal is proven only by findings of this task whose lineage reaches the
 * goal and whose cited evidence was found verbatim in tool output.
 */
export function checkGoalProof(taskId: string, cited: readonly ProofNode[]): ProofResult {
  if (cited.length === 0) return { ok: false, reason: 'No node cited' };
  for (const node of cited) {
    if (node.taskId !== taskId) return { ok: false, reason: `Node ${node.id} belongs to another task` };
    if (node.kind !== 'finding') return { ok: false, reason: `Node ${node.id} is not a finding` };
    if (!node.reachesGoal) return { ok: false, reason: `Node ${node.id} does not lead back to the goal` };
    if (node.evidenceVerdict !== 'evidence_checked') {
      return { ok: false, reason: `Finding ${node.id} has no verified evidence` };
    }
  }
  return { ok: true };
}
