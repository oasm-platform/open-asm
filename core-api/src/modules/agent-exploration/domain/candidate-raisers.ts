import type { CandidateStatus, EdgeKind, NodeKind } from './node-kind';

export interface RaiserNode {
  id: string;
  kind: NodeKind;
  status?: CandidateStatus | null;
  subagentId?: string | null;
  data?: Record<string, unknown>;
}

/**
 * The runs that raised a candidate: the one that wrote it and every run that
 * reported it again. A repeat is not a second node (signatures are unique), so
 * the only trace of it is the `derived_from` edge from that run's Result to the
 * candidate. An edge in the other direction (the candidate was handed to a run
 * as its parent) does not make that run a raiser. Derived from the graph, so it
 * needs no column of its own.
 */
export function candidateRaisers(
  nodes: readonly RaiserNode[],
  edges: ReadonlyArray<{ fromId: string; toId: string; kind: EdgeKind }>,
  candidateId: string,
): Set<string> {
  const raisers = new Set<string>();
  const candidate = nodes.find((n) => n.id === candidateId && n.kind === 'candidate');
  if (!candidate) return raisers;
  if (candidate.subagentId) raisers.add(candidate.subagentId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const edge of edges) {
    if (edge.toId !== candidateId || edge.kind !== 'derived_from') continue;
    const from = byId.get(edge.fromId);
    if (from?.kind === 'fact' && from.data?.result === true && from.subagentId) raisers.add(from.subagentId);
  }
  return raisers;
}
