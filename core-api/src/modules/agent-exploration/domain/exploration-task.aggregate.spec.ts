import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import { ExplorationTask, type GraphNode } from './exploration-task.aggregate';
import type { SubagentResultInput } from './subagent-result';

const make = () =>
  ExplorationTask.start({ id: 't1', conversationId: 'c1', workspaceId: 'w1', createdBy: 'u1', goal: 'find admin panels' });

const result = (extra: Partial<SubagentResultInput> = {}): SubagentResultInput => ({
  outcome: 'done',
  summary: 'Scanned the host',
  facts: [],
  candidates: [],
  openQuestions: [],
  ...extra,
});

const links = (extra: { parentNodeIds?: string[]; upstreamSubagentIds?: string[] } = {}) => ({
  parentNodeIds: [],
  upstreamSubagentIds: [],
  ...extra,
});

const ofKind = (t: ExplorationTask, kind: GraphNode['kind']) => t.nodes.filter((n) => n.kind === kind);
const edgesOfKind = (t: ExplorationTask, kind: string) => t.edges.filter((e) => e.kind === kind);
const resultNode = (t: ExplorationTask, subagentId: string) =>
  t.nodes.find((n) => n.kind === 'fact' && n.data?.result === true && n.subagentId === subagentId) as GraphNode;

describe('ExplorationTask', () => {
  it('starts running with one goal node and a started event', () => {
    const t = make();
    expect(t.status).toBe('running');
    expect(ofKind(t, 'goal')).toHaveLength(1);
    expect(t.pullEvents().map((e) => e.type)).toEqual(['ExplorationStarted']);
  });

  it('has no intent, budget or planner API any more', () => {
    const t = make() as unknown as Record<string, unknown>;
    for (const gone of [
      'addIntent', 'claimIntent', 'releaseClaim', 'attachSubagent', 'endIntent', 'cancelActiveIntents',
      'markPlanned', 'recordUsage', 'clearPlannerFailures', 'setPlannerTodos', 'addFact',
      'budget', 'usage', 'maxWorkers', 'lastPlannedVersion', 'plannerTodos',
    ]) {
      expect(t[gone]).toBeUndefined();
    }
  });

  describe('recordRunResult', () => {
    it('writes one Result fact for the run, anchored under the goal when no parent is given', () => {
      const t = make();
      t.pullEvents();
      const before = t.graphVersion;
      const out = t.recordRunResult('s1', result(), links());
      expect(out.changed).toBe(true);
      expect(out.lineageFallback).toBe(false);
      const node = resultNode(t, 's1');
      expect(node).toMatchObject({
        kind: 'fact',
        actor: 'worker',
        subagentId: 's1',
        status: null,
        summary: 'Scanned the host',
        data: { result: true, outcome: 'done' },
      });
      expect(out.resultNodeId).toBe(node.id);
      expect(t.edges).toEqual([{ fromId: t.goal.id, toId: node.id, kind: 'derived_from' }]);
      expect(t.graphVersion).toBe(before + 1);
      expect(t.pullEvents().map((e) => e.type)).toEqual(['ExplorationGraphChanged']);
    });

    it('keeps the specialist and the objective on the Result', () => {
      const t = make();
      t.recordRunResult('s1', result({ specialist: 'recon', objective: 'map the host' }), links());
      expect(resultNode(t, 's1').data).toMatchObject({ specialist: 'recon', objective: 'map the host' });
    });

    it('titles the Result with the first line of the summary, or the outcome when there is none', () => {
      const t = make();
      t.recordRunResult('s1', result({ summary: 'Found two hosts\nmore detail' }), links());
      t.recordRunResult('s2', result({ summary: '', outcome: 'blocked' }), links());
      expect(resultNode(t, 's1').title).toBe('Found two hosts');
      expect(resultNode(t, 's2').title).toBe('Run blocked');
    });

    it('is a no-op the second time for the same run', () => {
      const t = make();
      t.recordRunResult('s1', result({ facts: [{ value: 'port 80 open' }] }), links());
      const nodes = t.nodes.length;
      const edges = t.edges.length;
      const version = t.graphVersion;
      t.pullEvents();
      const again = t.recordRunResult('s1', result({ facts: [{ value: 'something new' }] }), links());
      expect(again.changed).toBe(false);
      expect(t.nodes).toHaveLength(nodes);
      expect(t.edges).toHaveLength(edges);
      expect(t.graphVersion).toBe(version);
      expect(t.pullEvents()).toEqual([]);
    });

    it('turns facts into fact nodes yielded by the Result, with their signature and assets', () => {
      const t = make();
      const out = t.recordRunResult(
        's1',
        result({ facts: [{ key: 'host:a.test', value: 'a.test runs nginx', assetIds: ['a1'] }, { value: 'no waf' }] }),
        links(),
      );
      const facts = ofKind(t, 'fact').filter((n) => n.data?.result !== true);
      expect(facts).toHaveLength(2);
      expect(facts[0]).toMatchObject({
        title: 'a.test runs nginx',
        actor: 'worker',
        subagentId: 's1',
        data: { signature: 'fact:host:a.test', key: 'host:a.test' },
      });
      const result1 = resultNode(t, 's1');
      expect(edgesOfKind(t, 'yields')).toEqual(
        facts.map((f) => ({ fromId: result1.id, toId: f.id, kind: 'yields' })),
      );
      expect(out.created).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: facts[0].id, kind: 'fact', assetIds: ['a1'] })]),
      );
      expect(out.duplicates).toEqual([]);
    });

    it('does not duplicate a fact with the same signature, from this run or an earlier one', () => {
      const t = make();
      t.recordRunResult('s1', result({ facts: [{ key: 'Host:A.test', value: 'one' }] }), links());
      const out = t.recordRunResult(
        's2',
        result({ facts: [{ key: ' host:a.test ', value: 'two' }, { value: 'same' }, { value: ' SAME ' }] }),
        links(),
      );
      const facts = ofKind(t, 'fact').filter((n) => n.data?.result !== true);
      expect(facts.map((f) => f.title)).toEqual(['one', 'same']);
      expect(out.duplicates).toHaveLength(2);
      expect(out.duplicates.every((d) => d.kind === 'fact')).toBe(true);
    });

    it('turns candidates into open candidate nodes with their detail', () => {
      const t = make();
      const out = t.recordRunResult(
        's1',
        result({
          candidates: [
            {
              title: 'Reflected XSS in q',
              severity: 'high',
              evidence: 'alert(1) reflected',
              assetIds: ['a1'],
              class: 'CWE-79',
              location: 'https://x.test/search',
              replay: 'GET /search?q=<script>',
              toolCallIds: ['tc1'],
            },
          ],
        }),
        links(),
      );
      const [cand] = ofKind(t, 'candidate');
      expect(cand).toMatchObject({
        title: 'Reflected XSS in q',
        summary: 'alert(1) reflected',
        status: 'open',
        actor: 'worker',
        subagentId: 's1',
        data: {
          severity: 'high',
          class: 'CWE-79',
          location: 'https://x.test/search',
          replay: 'GET /search?q=<script>',
          toolCallIds: ['tc1'],
        },
      });
      expect(cand.data?.signature).toMatch(/^cand:/);
      expect(out.candidates).toEqual([{ id: cand.id, title: 'Reflected XSS in q', duplicate: false }]);
      expect(edgesOfKind(t, 'yields')).toContainEqual({
        fromId: resultNode(t, 's1').id,
        toId: cand.id,
        kind: 'yields',
      });
    });

    it('keeps one candidate per signature and only links the new Result to the old candidate', () => {
      const t = make();
      const cand = { title: 'XSS', class: 'CWE-79', location: 'u', assetIds: ['a1'] };
      t.recordRunResult('s1', result({ candidates: [cand] }), links());
      const out = t.recordRunResult('s2', result({ candidates: [{ ...cand, title: 'Cross-site scripting' }] }), links());
      const [only] = ofKind(t, 'candidate');
      expect(ofKind(t, 'candidate')).toHaveLength(1);
      expect(out.candidates).toEqual([{ id: only.id, title: 'XSS', duplicate: true }]);
      expect(out.duplicates).toEqual([{ kind: 'candidate', existingId: only.id }]);
      expect(edgesOfKind(t, 'derived_from')).toContainEqual({
        fromId: resultNode(t, 's2').id,
        toId: only.id,
        kind: 'derived_from',
      });
      expect(only.subagentId).toBe('s1');
    });

    it('turns open questions into worker hints', () => {
      const t = make();
      t.recordRunResult('s1', result({ openQuestions: ['Is /admin behind SSO?'] }), links());
      const [hint] = ofKind(t, 'hint');
      expect(hint).toMatchObject({
        title: 'Is /admin behind SSO?',
        actor: 'worker',
        subagentId: 's1',
        data: { source: 'open_question' },
      });
      expect(edgesOfKind(t, 'yields')).toContainEqual({
        fromId: resultNode(t, 's1').id,
        toId: hint.id,
        kind: 'yields',
      });
    });

    it('hangs the Result under valid parents, and under the goal with lineageFallback when none is valid', () => {
      const t = make();
      t.recordRunResult('s1', result({ facts: [{ value: 'inventory' }] }), links());
      const inventory = ofKind(t, 'fact').find((n) => n.title === 'inventory') as GraphNode;
      const ok = t.recordRunResult('s2', result(), links({ parentNodeIds: [inventory.id] }));
      expect(ok.lineageFallback).toBe(false);
      expect(t.edges).toContainEqual({ fromId: inventory.id, toId: resultNode(t, 's2').id, kind: 'derived_from' });

      const hint = t.addHint({ title: 'operator note' });
      const bad = t.recordRunResult('s3', result(), links({ parentNodeIds: [hint.id, 'unknown'] }));
      expect(bad.lineageFallback).toBe(true);
      expect(t.edges).toContainEqual({ fromId: t.goal.id, toId: resultNode(t, 's3').id, kind: 'derived_from' });
    });

    it('links the Result of every upstream run (after and from) to the new Result, skipping runs without one', () => {
      const t = make();
      t.recordRunResult('s1', result(), links());
      t.recordRunResult('s2', result(), links());
      t.recordRunResult('s4', result(), links({ upstreamSubagentIds: ['s1', 's2', 's3', 's4'] }));
      const to = resultNode(t, 's4').id;
      const upstream = t.edges.filter((e) => e.toId === to && e.kind === 'derived_from').map((e) => e.fromId);
      expect(upstream).toEqual(
        expect.arrayContaining([t.goal.id, resultNode(t, 's1').id, resultNode(t, 's2').id]),
      );
      expect(upstream).toHaveLength(3);
    });

    it('never repeats an edge', () => {
      const t = make();
      t.recordRunResult('s1', result(), links());
      const s1 = resultNode(t, 's1').id;
      t.recordRunResult('s2', result(), links({ parentNodeIds: [s1], upstreamSubagentIds: ['s1'] }));
      const keys = t.edges.map((e) => `${e.fromId}|${e.toId}|${e.kind}`);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it('changes nothing after the end', () => {
      const t = make();
      t.end('stopped', 'user');
      const nodes = t.nodes.length;
      t.pullEvents();
      const out = t.recordRunResult('s1', result({ facts: [{ value: 'late' }] }), links());
      expect(out).toMatchObject({ changed: false, resultNodeId: null, created: [], duplicates: [] });
      expect(t.nodes).toHaveLength(nodes);
      expect(t.pullEvents()).toEqual([]);
    });
  });

  describe('Result of a run', () => {
    it('is only a fact: a finding that claims data.result for a run is not that run Result', () => {
      const t = make();
      t.addFinding('run-1', { title: 'SQLi', data: { result: true } }, [], null, 'evidence_checked');
      const out = t.recordRunResult('run-1', result({ summary: 'Real result' }), links());
      expect(out.changed).toBe(true);
      expect(resultNode(t, 'run-1')).toMatchObject({ kind: 'fact', summary: 'Real result' });
    });

    it('is not taken from a hint or a candidate that claims data.result for an upstream run', () => {
      const t = make();
      t.addHint({ title: 'steer', data: { result: true } });
      t.addFinding('up', { title: 'F', data: { result: true } }, [], null, null);
      const out = t.recordRunResult('down', result(), links({ upstreamSubagentIds: ['up'] }));
      expect(out.changed).toBe(true);
      const downResult = resultNode(t, 'down');
      expect(t.edges.filter((e) => e.toId === downResult.id && e.kind === 'derived_from')).toHaveLength(1);
    });
  });

  describe('applyVerdict', () => {
    const withCandidate = () => {
      const t = make();
      t.recordRunResult(
        'raiser',
        result({ candidates: [{ title: 'SQLi in id', class: 'CWE-89', location: '/item', assetIds: ['a1'] }] }),
        links(),
      );
      t.recordRunResult('verifier', result(), links());
      t.pullEvents();
      return { t, cand: ofKind(t, 'candidate')[0] };
    };

    it('confirms an open candidate and links the verifier Result to it with a verifies edge', () => {
      const { t, cand } = withCandidate();
      const before = t.graphVersion;
      const out = t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'dumped users' }, 'verifier');
      expect(out.changed).toBe(true);
      expect(cand.status).toBe('confirmed');
      expect(t.edges).toContainEqual({ fromId: resultNode(t, 'verifier').id, toId: cand.id, kind: 'verifies' });
      expect(t.graphVersion).toBe(before + 1);
      expect(t.pullEvents().map((e) => e.type)).toEqual(['ExplorationGraphChanged']);
    });

    it('keeps the evidence of a confirmation in a Confirmed fact linked from the verifier Result', () => {
      const { t, cand } = withCandidate();
      const out = t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'dumped users' }, 'verifier');
      expect(out.verdictNode).toMatchObject({
        kind: 'fact',
        title: 'Confirmed: SQLi in id',
        summary: 'dumped users',
        subagentId: 'verifier',
        data: { verdict: 'confirmed', candidateId: cand.id },
      });
      expect(out.verdictNode?.data?.ruledOut).toBeUndefined();
      const verifierResult = resultNode(t, 'verifier');
      expect(t.edges).toContainEqual({ fromId: verifierResult.id, toId: out.verdictNode?.id, kind: 'yields' });
      expect(t.edges).toContainEqual({ fromId: cand.id, toId: out.verdictNode?.id, kind: 'derived_from' });
      // The verifies edge still comes from the Result, not from the fact
      expect(t.edges).toContainEqual({ fromId: verifierResult.id, toId: cand.id, kind: 'verifies' });
      expect(edgesOfKind(t, 'verifies')).toHaveLength(1);
    });

    it('does not write the Confirmed fact twice when the same run repeats the confirmation', () => {
      const { t, cand } = withCandidate();
      t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'dumped users' }, 'verifier');
      const nodes = t.nodes.length;
      expect(t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'dumped users' }, 'verifier').changed).toBe(false);
      expect(t.nodes).toHaveLength(nodes);
    });

    it('rules a candidate out and records a "Ruled out" fact so the idea is not repeated', () => {
      const { t, cand } = withCandidate();
      const out = t.applyVerdict(cand.id, { status: 'ruled_out', evidence: 'parameterized' }, 'verifier');
      expect(cand.status).toBe('ruled_out');
      expect(out.verdictNode).toMatchObject({
        kind: 'fact',
        title: 'Ruled out: SQLi in id',
        summary: 'parameterized',
        subagentId: 'verifier',
        data: { ruledOut: true, verdict: 'ruled_out', candidateId: cand.id },
      });
      expect(t.edges).toContainEqual({ fromId: cand.id, toId: out.verdictNode?.id, kind: 'derived_from' });
    });

    it('records an inconclusive verdict as a fact and leaves the candidate open', () => {
      const { t, cand } = withCandidate();
      const out = t.applyVerdict(cand.id, { status: 'inconclusive', evidence: 'blocked by WAF' }, 'verifier');
      expect(cand.status).toBe('open');
      expect(out.verdictNode).toMatchObject({
        kind: 'fact',
        title: 'Inconclusive: SQLi in id',
        data: { verdict: 'inconclusive', candidateId: cand.id },
      });
      expect(out.verdictNode?.data?.ruledOut).toBeUndefined();
    });

    it('refuses a verdict from the run that raised the candidate', () => {
      const { t, cand } = withCandidate();
      expect(() => t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'raiser')).toThrow(ConflictError);
      expect(cand.status).toBe('open');
    });

    describe('a run that reported the candidate again', () => {
      const same = { title: 'SQLi in id', class: 'CWE-89', location: '/item', assetIds: ['a1'] };

      it('is a raiser too: it cannot judge the candidate it duplicated', () => {
        const { t, cand } = withCandidate();
        t.recordRunResult('dup', result({ candidates: [same] }), links());
        for (const status of ['confirmed', 'ruled_out', 'inconclusive'] as const) {
          expect(() => t.applyVerdict(cand.id, { status, evidence: 'x' }, 'dup')).toThrow(ConflictError);
        }
        expect(cand.status).toBe('open');
        expect(edgesOfKind(t, 'verifies')).toHaveLength(0);
      });

      it('is a raiser even when it was dispatched on the candidate', () => {
        const { t, cand } = withCandidate();
        t.recordRunResult('dup', result({ candidates: [same] }), links({ parentNodeIds: [cand.id] }));
        expect(() => t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'dup')).toThrow(ConflictError);
        expect(cand.status).toBe('open');
      });

      it('does not stop a run that never reported the candidate, even when it was dispatched on it', () => {
        const { t, cand } = withCandidate();
        t.recordRunResult('other', result(), links({ parentNodeIds: [cand.id] }));
        expect(t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'other').changed).toBe(true);
      });
    });

    it('lets a retest judge a confirmed candidate again, but never a ruled-out one', () => {
      const { t, cand } = withCandidate();
      t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'verifier');
      t.recordRunResult('retester', result(), links());
      t.applyVerdict(cand.id, { status: 'ruled_out', evidence: 'fixed' }, 'retester');
      expect(cand.status).toBe('ruled_out');
      expect(() => t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'verifier')).toThrow(ConflictError);
    });

    it('is idempotent for the same verifier and verdict', () => {
      const { t, cand } = withCandidate();
      t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'verifier');
      const edges = t.edges.length;
      const version = t.graphVersion;
      expect(t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'verifier').changed).toBe(false);
      expect(t.edges).toHaveLength(edges);
      expect(t.graphVersion).toBe(version);
    });

    it('falls back to a fact to carry the verifies edge when the verifier has no Result yet', () => {
      const t = make();
      t.recordRunResult('raiser', result({ candidates: [{ title: 'IDOR', assetIds: [] }] }), links());
      const cand = ofKind(t, 'candidate')[0];
      const out = t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'other user data' }, 'verifier');
      expect(out.verdictNode?.title).toBe('Confirmed: IDOR');
      expect(t.edges).toContainEqual({ fromId: out.verdictNode?.id, toId: cand.id, kind: 'verifies' });
    });

    it('fails for an unknown node or a node that is not a candidate', () => {
      const { t } = withCandidate();
      expect(() => t.applyVerdict('missing', { status: 'confirmed', evidence: '' }, 'verifier')).toThrow(NotFoundError);
      expect(() => t.applyVerdict(t.goal.id, { status: 'confirmed', evidence: '' }, 'verifier')).toThrow(NotFoundError);
    });

    it('changes nothing after the end', () => {
      const { t, cand } = withCandidate();
      t.end('stopped', 'user');
      expect(t.applyVerdict(cand.id, { status: 'confirmed', evidence: 'x' }, 'verifier').changed).toBe(false);
      expect(cand.status).toBe('open');
    });
  });

  describe('addFinding', () => {
    const finding = (
      t: ExplorationTask,
      subagentId: string,
      parentIds: string[],
      extra: { severity?: string; verdict?: 'evidence_checked' | 'unverified' | 'output_expired' | null } = {},
    ) =>
      t.addFinding(
        subagentId,
        { title: 'SQL injection', summary: 'evidence', data: extra.severity ? { severity: extra.severity } : {} },
        parentIds,
        'v1',
        extra.verdict === undefined ? 'evidence_checked' : extra.verdict,
      );

    it('records a worker finding with its vulnerability and checked evidence, proven from the goal by default', () => {
      const t = make();
      t.pullEvents();
      const out = finding(t, 's1', [], { severity: 'high' });
      expect(out).toMatchObject({ changed: true, lineageFallback: false, confirmedCandidateIds: [] });
      expect(out.node).toMatchObject({
        kind: 'finding',
        actor: 'worker',
        subagentId: 's1',
        vulnerabilityId: 'v1',
        data: { severity: 'high', evidenceVerdict: 'evidence_checked' },
      });
      expect(t.edges).toEqual([{ fromId: t.goal.id, toId: out.node?.id, kind: 'proves' }]);
      expect(t.pullEvents().map((e) => e.type)).toEqual(['ExplorationGraphChanged']);
    });

    it('never lets caller data override the evidence verdict', () => {
      const t = make();
      const out = t.addFinding(
        's1',
        { title: 'x', data: { evidenceVerdict: 'evidence_checked' } },
        [],
        'v1',
        'unverified',
      );
      expect(out.node?.data?.evidenceVerdict).toBe('unverified');
    });

    it('confirms an open candidate when a different run proves it', () => {
      const t = make();
      t.recordRunResult('raiser', result({ candidates: [{ title: 'XSS', assetIds: [] }] }), links());
      const cand = ofKind(t, 'candidate')[0];
      const out = finding(t, 'verifier', [cand.id]);
      expect(out.confirmedCandidateIds).toEqual([cand.id]);
      expect(cand.status).toBe('confirmed');
      expect(t.edges).toContainEqual({ fromId: cand.id, toId: out.node?.id, kind: 'proves' });
    });

    // Q16: another run's say-so is not proof; only evidence the server checked is
    it.each(['unverified', 'output_expired', null] as const)(
      'keeps a candidate open when the proving run has evidence verdict %s, but still links and records the finding',
      (verdict) => {
        const t = make();
        t.recordRunResult('raiser', result({ candidates: [{ title: 'XSS', assetIds: [] }] }), links());
        const cand = ofKind(t, 'candidate')[0];
        const out = finding(t, 'verifier', [cand.id], { verdict });
        expect(out.changed).toBe(true);
        expect(out.confirmedCandidateIds).toEqual([]);
        expect(cand.status).toBe('open');
        expect(t.edges).toContainEqual({ fromId: cand.id, toId: out.node?.id, kind: 'proves' });
      },
    );

    it('does not confirm a candidate on its own run, nor revive a ruled-out one', () => {
      const t = make();
      t.recordRunResult(
        'raiser',
        result({ candidates: [{ title: 'XSS', assetIds: [] }, { title: 'CSRF', assetIds: [] }] }),
        links(),
      );
      const [own, ruled] = ofKind(t, 'candidate');
      finding(t, 'raiser', [own.id]);
      expect(own.status).toBe('open');
      t.recordRunResult('v', result(), links());
      t.applyVerdict(ruled.id, { status: 'ruled_out', evidence: 'no' }, 'v');
      expect(finding(t, 'other', [ruled.id]).confirmedCandidateIds).toEqual([]);
      expect(ruled.status).toBe('ruled_out');
    });

    it('does not confirm a candidate for a run that reported it again, only links the finding', () => {
      const t = make();
      const same = { title: 'XSS', class: 'CWE-79', location: 'u', assetIds: ['a1'] };
      t.recordRunResult('raiser', result({ candidates: [same] }), links());
      t.recordRunResult('dup', result({ candidates: [same] }), links());
      const cand = ofKind(t, 'candidate')[0];
      const out = finding(t, 'dup', [cand.id]);
      expect(out).toMatchObject({ changed: true, confirmedCandidateIds: [] });
      expect(cand.status).toBe('open');
      expect(t.edges).toContainEqual({ fromId: cand.id, toId: out.node?.id, kind: 'proves' });
    });

    it('is idempotent per run and vulnerability: a repeat returns the first finding and adds none', () => {
      const t = make();
      const first = finding(t, 's1', []);
      const version = t.graphVersion;
      const edges = t.edges.length;
      const again = finding(t, 's1', []);
      expect(again).toMatchObject({ changed: false, confirmedCandidateIds: [] });
      expect(again.node?.id).toBe(first.node?.id);
      expect(ofKind(t, 'finding')).toHaveLength(1);
      expect(t.edges).toHaveLength(edges);
      expect(t.graphVersion).toBe(version);
    });

    it('still records a finding of another run for the same vulnerability', () => {
      const t = make();
      finding(t, 's1', []);
      expect(finding(t, 's2', []).changed).toBe(true);
      expect(ofKind(t, 'finding')).toHaveLength(2);
    });

    it('does not collapse findings that name no vulnerability', () => {
      const t = make();
      t.addFinding('s1', { title: 'a' }, [], null, 'evidence_checked');
      expect(t.addFinding('s1', { title: 'b' }, [], null, 'evidence_checked').changed).toBe(true);
      expect(ofKind(t, 'finding')).toHaveLength(2);
    });

    it('lets a repeat that the server could check replace a finding it could not', () => {
      const t = make();
      finding(t, 's1', [], { verdict: 'unverified' });
      expect(finding(t, 's1', [], { verdict: 'unverified' }).changed).toBe(false);
      const upgraded = finding(t, 's1', [], { verdict: 'evidence_checked' });
      expect(upgraded.changed).toBe(true);
      expect(finding(t, 's1', [], { verdict: 'evidence_checked' }).changed).toBe(false);
      expect(ofKind(t, 'finding')).toHaveLength(2);
    });

    it('reports a ruled-out parent candidate instead of attaching silently', () => {
      const t = make();
      t.recordRunResult('raiser', result({ candidates: [{ title: 'CSRF', assetIds: [] }] }), links());
      t.recordRunResult('v', result(), links());
      const [ruled] = ofKind(t, 'candidate');
      t.applyVerdict(ruled.id, { status: 'ruled_out', evidence: 'no' }, 'v');
      const out = finding(t, 'other', [ruled.id]);
      expect(out).toMatchObject({ changed: true, confirmedCandidateIds: [], ruledOutCandidateIds: [ruled.id] });
      expect(ruled.status).toBe('ruled_out');
    });

    it('falls back to the goal for an invalid parent', () => {
      const t = make();
      const out = finding(t, 's1', ['unknown']);
      expect(out.lineageFallback).toBe(true);
      expect(t.edges).toContainEqual({ fromId: t.goal.id, toId: out.node?.id, kind: 'proves' });
    });

    it('changes nothing after the end', () => {
      const t = make();
      t.end('stopped', 'user');
      expect(finding(t, 's1', [])).toMatchObject({ changed: false, node: null });
      expect(ofKind(t, 'finding')).toHaveLength(0);
    });
  });

  describe('addHint and end', () => {
    it('keeps an operator hint after the end without raising the graph version', () => {
      const t = make();
      t.end('stopped', 'user');
      const before = t.graphVersion;
      const hint = t.addHint({ title: 'note', summary: 's' });
      expect(hint).toMatchObject({ kind: 'hint', actor: 'operator', summary: 's' });
      expect(hint.subagentId).toBeUndefined();
      expect(t.graphVersion).toBe(before);
    });

    it('raises the graph version for a hint while running', () => {
      const t = make();
      const before = t.graphVersion;
      t.addHint({ title: 'note' });
      expect(t.graphVersion).toBe(before + 1);
    });

    it('is final once ended', () => {
      const t = make();
      t.end('proven', 'done');
      expect(t.status).toBe('proven');
      expect(() => t.end('failed', 'x')).toThrow('ended');
    });
  });
});
