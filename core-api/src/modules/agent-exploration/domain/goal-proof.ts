import { candidateRaisers, type RaiserNode } from './candidate-raisers';
import type { EdgeKind, NodeKind } from './node-kind';

/** True when following edges backwards from `nodeId` reaches the goal */
export function reachesGoal(
  edges: ReadonlyArray<{ fromId: string; toId: string }>,
  nodeId: string,
  goalId: string,
): boolean {
  const parents = new Map<string, string[]>();
  for (const edge of edges) {
    const list = parents.get(edge.toId);
    if (list) list.push(edge.fromId);
    else parents.set(edge.toId, [edge.fromId]);
  }
  const seen = new Set<string>();
  const queue = [nodeId];
  // A read index instead of `shift()`, which moves the whole queue each time
  for (let next = 0; next < queue.length; next += 1) {
    const id = queue[next];
    if (id === goalId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const parent of parents.get(id) ?? []) queue.push(parent);
  }
  return false;
}

/**
 * True when the finding was proven from a candidate that a run other than the
 * ones that raised it (its creator and every run that reported it again)
 * settled: a `verifies` edge from such a run, or a finding of such a run whose
 * evidence the server checked. The aggregate only confirms across runs; this
 * is the second line should a raiser's confirmation ever be in the graph.
 */
export function isIndependentlyVerified(
  nodes: readonly RaiserNode[],
  edges: ReadonlyArray<{ fromId: string; toId: string; kind: EdgeKind }>,
  findingId: string,
): boolean {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return edges.some((edge) => {
    if (edge.toId !== findingId || edge.kind !== 'proves') return false;
    const parent = byId.get(edge.fromId);
    if (parent?.kind !== 'candidate' || parent.status !== 'confirmed') return false;
    const raisers = candidateRaisers(nodes, edges, parent.id);
    // Nodes that carry no run (not a real graph): nobody to exclude
    if (raisers.size === 0) return true;
    const byOther = (nodeId: string): RaiserNode | undefined => {
      const node = byId.get(nodeId);
      return node?.subagentId && !raisers.has(node.subagentId) ? node : undefined;
    };
    return edges.some((e) => {
      if (e.kind === 'verifies' && e.toId === parent.id) return byOther(e.fromId) !== undefined;
      if (e.kind === 'proves' && e.fromId === parent.id) {
        const proof = byOther(e.toId);
        return proof?.kind === 'finding' && proof.data?.evidenceVerdict === 'evidence_checked';
      }
      return false;
    });
  });
}

export interface ProofNode {
  id: string;
  kind: NodeKind;
  taskId: string;
  evidenceVerdict: 'evidence_checked' | 'unverified' | 'output_expired' | null;
  /** The lineage of the node reaches the goal */
  reachesGoal: boolean;
  /** As the proposing run rated it; absent or unrecognized counts as severe */
  severity?: string | null;
  /** See {@link isIndependentlyVerified} */
  independentlyVerified?: boolean;
}

export type ProofResult = { ok: true } | { ok: false; reason: string };

/** The only ratings that skip the independent verification; everything else, unknown or missing included, is severe */
const BELOW_HIGH: ReadonlySet<string> = new Set(['low', 'medium', 'info']);

/** Longest rating kept; a longer one is not a rating */
const SEVERITY_MAX_LENGTH = 20;

/** Trimmed, lower case and one line; a text that is too long to be a rating becomes 'unknown' (severe), never a cut prefix */
export function normalizeSeverity(severity: string | null | undefined): string | undefined {
  const flat = severity?.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!flat) return undefined;
  return flat.length > SEVERITY_MAX_LENGTH ? 'unknown' : flat;
}

/** True unless the rating is explicitly low, medium or info (any case, any padding) */
export function isSevere(severity: string | null | undefined): boolean {
  return !BELOW_HIGH.has(severity?.trim().toLowerCase() ?? '');
}

/**
 * A goal is proven only by findings of this task whose lineage reaches the
 * goal and whose cited evidence was found verbatim in tool output. A finding
 * not explicitly rated low, medium or info also needs a confirmation from a
 * run other than the ones that raised its candidate.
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
    if (isSevere(node.severity) && !node.independentlyVerified) {
      const rating = node.severity?.trim().toLowerCase() || 'not rated';
      return {
        ok: false,
        reason: `Finding ${node.id} is ${rating} and needs an independent verification: have a different run confirm its candidate`,
      };
    }
  }
  return { ok: true };
}
