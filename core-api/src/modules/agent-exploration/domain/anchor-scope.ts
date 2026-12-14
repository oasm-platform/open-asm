export interface ResolvedAnchors {
  accepted: string[];
  rejected: string[];
}

/**
 * Anchors may only point at assets of the task's workspace that are inside
 * the scope snapshot taken at start (no snapshot: the whole workspace). The
 * rest is rejected and reported back, never silently dropped.
 */
export function resolveAnchors(
  requested: readonly string[],
  inWorkspace: ReadonlySet<string>,
  scope: ReadonlySet<string> | null,
): ResolvedAnchors {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const id of new Set(requested)) {
    const allowed = inWorkspace.has(id) && (scope === null || scope.has(id));
    (allowed ? accepted : rejected).push(id);
  }
  return { accepted, rejected };
}
