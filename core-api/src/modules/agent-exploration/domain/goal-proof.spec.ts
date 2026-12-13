import { checkGoalProof, type ProofNode } from './goal-proof';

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
