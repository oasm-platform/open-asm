import { candidateRaisers } from './candidate-raisers';
import { checkGoalProof, isIndependentlyVerified, reachesGoal, type ProofNode } from './goal-proof';

const finding = (
  id: string,
  verdict: ProofNode['evidenceVerdict'],
  extra: Partial<ProofNode> = {},
): ProofNode => ({
  id,
  kind: 'finding',
  taskId: 't1',
  evidenceVerdict: verdict,
  reachesGoal: true,
  severity: 'medium',
  independentlyVerified: false,
  ...extra,
});

describe('checkGoalProof', () => {
  it('accepts evidence-checked findings whose lineage reaches the goal', () => {
    expect(checkGoalProof('t1', [finding('a', 'evidence_checked')])).toEqual({ ok: true });
  });

  it('refuses an empty citation list', () => {
    expect(checkGoalProof('t1', [])).toEqual({ ok: false, reason: 'No node cited' });
  });

  it('refuses a finding without verified evidence', () => {
    expect(checkGoalProof('t1', [finding('a', 'unverified')]).ok).toBe(false);
  });

  it('refuses a node of another task or kind, or one that does not reach the goal', () => {
    expect(checkGoalProof('t2', [finding('a', 'evidence_checked')]).ok).toBe(false);
    expect(checkGoalProof('t1', [{ ...finding('a', 'evidence_checked'), kind: 'fact' }]).ok).toBe(false);
    expect(checkGoalProof('t1', [{ ...finding('a', 'evidence_checked'), kind: 'candidate' }]).ok).toBe(false);
    expect(checkGoalProof('t1', [finding('a', 'evidence_checked', { reachesGoal: false })]).ok).toBe(false);
  });

  describe('independent verification of severe findings', () => {
    it.each(['high', 'critical', 'HIGH', ' Critical '])(
      'refuses a %s finding no other run confirmed',
      (severity) => {
        const result = checkGoalProof('t1', [finding('a', 'evidence_checked', { severity })]);
        expect(result).toEqual({
          ok: false,
          reason: expect.stringContaining('independent verification'),
        });
      },
    );

    it('accepts a severe finding that was confirmed independently', () => {
      expect(
        checkGoalProof('t1', [finding('a', 'evidence_checked', { severity: 'critical', independentlyVerified: true })]),
      ).toEqual({ ok: true });
    });

    it('still needs checked evidence on a severe, independently confirmed finding', () => {
      expect(
        checkGoalProof('t1', [finding('a', 'unverified', { severity: 'high', independentlyVerified: true })]).ok,
      ).toBe(false);
    });

    it.each(['medium', 'low', 'info', ' LOW ', 'Info'])('does not ask it of a %s finding', (severity) => {
      expect(checkGoalProof('t1', [finding('a', 'evidence_checked', { severity })])).toEqual({ ok: true });
    });

    // Anything that is not explicitly below high counts as severe: a rating the code does not know is no excuse
    it.each(['catastrophic', 'informational', 'unknown', 'severe', 'low medium', '', '  ', null, undefined])(
      'treats the rating %p as severe',
      (severity) => {
        expect(checkGoalProof('t1', [finding('a', 'evidence_checked', { severity: severity as string | null })])).toEqual({
          ok: false,
          reason: expect.stringContaining('independent verification'),
        });
      },
    );

    it('lets an independent confirmation clear an unrecognized rating', () => {
      expect(
        checkGoalProof('t1', [finding('a', 'evidence_checked', { severity: 'catastrophic', independentlyVerified: true })]),
      ).toEqual({ ok: true });
    });
  });
});

describe('isIndependentlyVerified', () => {
  const nodes = [
    { id: 'c1', kind: 'candidate' as const, status: 'confirmed' as const },
    { id: 'c2', kind: 'candidate' as const, status: 'open' as const },
    { id: 'c3', kind: 'candidate' as const, status: 'ruled_out' as const },
    { id: 'f1', kind: 'finding' as const, status: null },
    { id: 'f2', kind: 'finding' as const, status: null },
    { id: 'f3', kind: 'finding' as const, status: null },
    { id: 'f4', kind: 'finding' as const, status: null },
  ];
  const edges = [
    { fromId: 'c1', toId: 'f1', kind: 'proves' as const },
    { fromId: 'c2', toId: 'f2', kind: 'proves' as const },
    { fromId: 'c3', toId: 'f3', kind: 'proves' as const },
    { fromId: 'goal', toId: 'f4', kind: 'proves' as const },
  ];

  it('is true only for a finding proven from a confirmed candidate', () => {
    expect(isIndependentlyVerified(nodes, edges, 'f1')).toBe(true);
    expect(isIndependentlyVerified(nodes, edges, 'f2')).toBe(false);
    expect(isIndependentlyVerified(nodes, edges, 'f3')).toBe(false);
    expect(isIndependentlyVerified(nodes, edges, 'f4')).toBe(false);
    expect(isIndependentlyVerified(nodes, edges, 'missing')).toBe(false);
  });
});

describe('candidateRaisers and independent verification by other runs', () => {
  const nodes = [
    { id: 'c1', kind: 'candidate' as const, status: 'confirmed' as const, subagentId: 'A' },
    { id: 'rA', kind: 'fact' as const, status: null, subagentId: 'A', data: { result: true } },
    { id: 'rB', kind: 'fact' as const, status: null, subagentId: 'B', data: { result: true } },
    { id: 'rV', kind: 'fact' as const, status: null, subagentId: 'V', data: { result: true } },
    { id: 'f1', kind: 'finding' as const, status: null, subagentId: 'B', data: { evidenceVerdict: 'evidence_checked' } },
    { id: 'f2', kind: 'finding' as const, status: null, subagentId: 'V', data: { evidenceVerdict: 'evidence_checked' } },
    { id: 'f3', kind: 'finding' as const, status: null, subagentId: 'V', data: { evidenceVerdict: 'unverified' } },
  ];
  // B reported the candidate again (rB -> c1 derived_from); A is its creator
  const raiserEdges = [{ fromId: 'rB', toId: 'c1', kind: 'derived_from' as const }];

  it('names the creator and every run whose Result has a derived_from edge to the candidate', () => {
    expect([...candidateRaisers(nodes, raiserEdges, 'c1')].sort()).toEqual(['A', 'B']);
  });

  it('does not count a run the candidate was handed to (the edge goes from the candidate)', () => {
    const handedTo = [{ fromId: 'c1', toId: 'rV', kind: 'derived_from' as const }];
    expect([...candidateRaisers(nodes, handedTo, 'c1')]).toEqual(['A']);
  });

  it('does not count the verdict facts or other node kinds as raisers', () => {
    const edges = [{ fromId: 'c1', toId: 'f2', kind: 'derived_from' as const }];
    expect([...candidateRaisers(nodes, edges, 'c1')]).toEqual(['A']);
    expect(candidateRaisers(nodes, edges, 'rA').size).toBe(0);
  });

  it('is not verified when only a raiser confirmed the candidate', () => {
    const edges = [
      ...raiserEdges,
      { fromId: 'rB', toId: 'c1', kind: 'verifies' as const },
      { fromId: 'c1', toId: 'f1', kind: 'proves' as const },
    ];
    expect(isIndependentlyVerified(nodes, edges, 'f1')).toBe(false);
  });

  it('is verified when a run that did not raise it settled it with a verifies edge', () => {
    const edges = [
      ...raiserEdges,
      { fromId: 'rV', toId: 'c1', kind: 'verifies' as const },
      { fromId: 'c1', toId: 'f1', kind: 'proves' as const },
    ];
    expect(isIndependentlyVerified(nodes, edges, 'f1')).toBe(true);
  });

  it('is verified when a non-raiser proved it with checked evidence, and not with unchecked evidence', () => {
    const edges = [
      ...raiserEdges,
      { fromId: 'c1', toId: 'f1', kind: 'proves' as const },
      { fromId: 'c1', toId: 'f2', kind: 'proves' as const },
      { fromId: 'c1', toId: 'f3', kind: 'proves' as const },
    ];
    expect(isIndependentlyVerified(nodes, edges, 'f2')).toBe(true);
    expect(isIndependentlyVerified(nodes, edges, 'f1')).toBe(true); // f2 also proves c1
    expect(isIndependentlyVerified(nodes, [...raiserEdges, { fromId: 'c1', toId: 'f1', kind: 'proves' as const }, { fromId: 'c1', toId: 'f3', kind: 'proves' as const }], 'f1')).toBe(false);
  });
});

describe('reachesGoal', () => {
  const edges = [
    { fromId: 'goal', toId: 'r1', kind: 'derived_from' as const },
    { fromId: 'r1', toId: 'f1', kind: 'yields' as const },
    { fromId: 'f1', toId: 'r2', kind: 'derived_from' as const },
    { fromId: 'r2', toId: 'x1', kind: 'proves' as const },
    { fromId: 'lost', toId: 'x2', kind: 'proves' as const },
  ];

  it('follows the edges back through facts and results to the goal', () => {
    expect(reachesGoal(edges, 'x1', 'goal')).toBe(true);
    expect(reachesGoal(edges, 'f1', 'goal')).toBe(true);
  });

  it('is false for a node whose lineage ends elsewhere', () => {
    expect(reachesGoal(edges, 'x2', 'goal')).toBe(false);
    expect(reachesGoal(edges, 'unknown', 'goal')).toBe(false);
  });

  it('terminates on a cycle that does not touch the goal', () => {
    const cyclic = [
      { fromId: 'a', toId: 'b', kind: 'derived_from' as const },
      { fromId: 'b', toId: 'a', kind: 'verifies' as const },
    ];
    expect(reachesGoal(cyclic, 'a', 'goal')).toBe(false);
  });

  // Counts edge reads instead of timing the call: a wall-clock bound was flaky
  // under the parallel suite. Rescanning the edges per visited node would read
  // them once per node (billions of reads here); a linear walk reads each edge
  // a constant number of times.
  it('stays linear in the edges: a node with tens of thousands of parents and a long chain', () => {
    const SIZE = 60_000;
    const READS_PER_EDGE = 3;
    let reads = 0;
    const counted = (fromId: string, toId: string) => ({
      get fromId() {
        reads += 1;
        return fromId;
      },
      get toId() {
        reads += 1;
        return toId;
      },
    });
    const hub = Array.from({ length: SIZE }, (_, i) => counted('leaf' + i, 'hub'));
    const chain = Array.from({ length: SIZE }, (_, i) => counted(i === 0 ? 'goal' : 'n' + (i - 1), 'n' + i));

    expect(reachesGoal(hub, 'hub', 'goal')).toBe(false);
    expect(reads).toBeLessThanOrEqual(READS_PER_EDGE * SIZE);
    reads = 0;
    expect(reachesGoal(chain, 'n' + (SIZE - 1), 'goal')).toBe(true);
    expect(reads).toBeLessThanOrEqual(READS_PER_EDGE * SIZE);
  });
});
