import { checkGoalProof, reachesGoal, type ProofNode } from './goal-proof';

const finding = (id: string, verdict: ProofNode['evidenceVerdict'], reaches = true): ProofNode => ({
  id, kind: 'finding', taskId: 't1', evidenceVerdict: verdict, reachesGoal: reaches,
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
    expect(checkGoalProof('t1', [finding('a', 'evidence_checked', false)]).ok).toBe(false);
  });
});

describe('reachesGoal', () => {
  const edges = [
    { fromId: 'goal', toId: 'i1', kind: 'spawns' as const },
    { fromId: 'i1', toId: 'f1', kind: 'yields' as const },
    { fromId: 'f1', toId: 'i2', kind: 'spawns' as const },
    { fromId: 'i2', toId: 'x1', kind: 'proves' as const },
    { fromId: 'lost', toId: 'x2', kind: 'proves' as const },
  ];

  it('follows the edges back through facts and intents to the goal', () => {
    expect(reachesGoal(edges, 'x1', 'goal')).toBe(true);
    expect(reachesGoal(edges, 'f1', 'goal')).toBe(true);
  });

  it('is false for a node whose lineage ends elsewhere', () => {
    expect(reachesGoal(edges, 'x2', 'goal')).toBe(false);
    expect(reachesGoal(edges, 'unknown', 'goal')).toBe(false);
  });

  it('terminates on a cycle that does not touch the goal', () => {
    const cyclic = [
      { fromId: 'a', toId: 'b', kind: 'spawns' as const },
      { fromId: 'b', toId: 'a', kind: 'spawns' as const },
    ];
    expect(reachesGoal(cyclic, 'a', 'goal')).toBe(false);
  });
});
