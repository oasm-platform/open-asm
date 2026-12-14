import { ExplorationTask } from './exploration-task.aggregate';

const make = () => ExplorationTask.start({ id: 't1', conversationId: 'c1', workspaceId: 'w1', createdBy: 'u1', goal: 'find admin panels' });

describe('ExplorationTask', () => {
  it('starts running with one goal node and version 0 events recorded', () => {
    const t = make();
    expect(t.status).toBe('running');
    expect(t.nodes.filter((n) => n.kind === 'goal')).toHaveLength(1);
    expect(t.pullEvents().map((e) => e.type)).toContain('ExplorationStarted');
  });

  it('lets only the planner create intents, and bumps graphVersion per write', () => {
    const t = make();
    expect(() => t.addIntent('worker', { title: 'x', parentIds: [] })).toThrow('Only the planner');
    const before = t.graphVersion;
    const intent = t.addIntent('planner', { title: 'scan', parentIds: [] });
    expect(intent.status).toBe('open');
    expect(intent.lineageFallback).toBe(true);
    expect(t.graphVersion).toBe(before + 1);
  });

  it('records facts and findings only from a claimed intent of the task', () => {
    const t = make();
    const i = t.addIntent('planner', { title: 'scan', parentIds: [] });
    expect(() => t.addFact(i.id, { title: 'f' })).toThrow('claimed');
    t.claimIntent(i.id);
    const fact = t.addFact(i.id, { title: 'port 80 open' });
    expect(fact.kind).toBe('fact');
    const finding = t.addFinding(i.id, { title: 'xss', vulnerabilityId: 'v1' });
    expect(finding.kind).toBe('finding');
  });

  it('claims an intent once', () => {
    const t = make();
    const i = t.addIntent('planner', { title: 'scan', parentIds: [] });
    t.claimIntent(i.id);
    expect(() => t.claimIntent(i.id)).toThrow('not open');
  });

  it('is final once ended, except for hints', () => {
    const t = make();
    t.end('stopped', 'user');
    expect(t.status).toBe('stopped');
    expect(() => t.addIntent('planner', { title: 'x', parentIds: [] })).toThrow('ended');
    expect(() => t.end('failed', 'x')).toThrow('ended');
    expect(t.addHint({ title: 'note' }).kind).toBe('hint');
  });

  it('caps the number of intents', () => {
    const t = make();
    for (let k = 0; k < 300; k += 1) t.addIntent('planner', { title: 'i' + k, parentIds: [] });
    expect(() => t.addIntent('planner', { title: 'over', parentIds: [] })).toThrow('limit');
  });

  describe('intent lifecycle', () => {
    const claimed = (t: ExplorationTask) => {
      const i = t.addIntent('planner', { title: 'scan', parentIds: [] });
      t.claimIntent(i.id, 'worker-1');
      t.pullEvents();
      return i;
    };

    it('ends a claimed intent as done, announcing it and raising the graph version', () => {
      const t = make();
      const i = claimed(t);
      const before = t.graphVersion;
      const result = t.endIntent(i.id, 'done');
      expect(result.changed).toBe(true);
      expect(result.node.status).toBe('done');
      expect(t.graphVersion).toBe(before + 1);
      expect(t.pullEvents().map((e) => e.type)).toEqual(['ExplorationGraphChanged', 'IntentEnded']);
    });

    it('ignores a second end report of the same intent', () => {
      const t = make();
      const i = claimed(t);
      t.endIntent(i.id, 'failed');
      const before = t.graphVersion;
      expect(t.endIntent(i.id, 'done')).toMatchObject({ changed: false });
      expect(t.graphVersion).toBe(before);
      expect(t.nodes.find((n) => n.id === i.id)?.status).toBe('failed');
    });

    it('lets an open intent be cancelled but not completed', () => {
      const t = make();
      const i = t.addIntent('planner', { title: 'scan', parentIds: [] });
      expect(() => t.endIntent(i.id, 'done')).toThrow('claimed');
      expect(t.endIntent(i.id, 'cancelled').node.status).toBe('cancelled');
    });

    it('puts a claim back on the frontier without waking the planner, or fails it past the limit', () => {
      const t = make();
      const i = claimed(t);
      const before = t.graphVersion;
      t.releaseClaim(i.id, 'open');
      expect(t.graphVersion).toBe(before);
      expect(t.nodes.find((n) => n.id === i.id)).toMatchObject({ status: 'open', claimedBy: null, subagentId: null });
      t.claimIntent(i.id, 'worker-2');
      t.releaseClaim(i.id, 'failed');
      expect(t.nodes.find((n) => n.id === i.id)?.status).toBe('failed');
      expect(t.graphVersion).toBe(before + 2);
    });

    it('remembers the subagent that serves a claimed intent only', () => {
      const t = make();
      const open = t.addIntent('planner', { title: 'a', parentIds: [] });
      expect(() => t.attachSubagent(open.id, 's1')).toThrow('claimed');
      const i = claimed(t);
      const before = t.graphVersion;
      expect(t.attachSubagent(i.id, 's1').subagentId).toBe('s1');
      expect(t.graphVersion).toBe(before);
    });

    it('cancels every open and claimed intent at once and returns the subagents to stop', () => {
      const t = make();
      const a = claimed(t);
      t.attachSubagent(a.id, 's1');
      const b = t.addIntent('planner', { title: 'b', parentIds: [] });
      const c = t.addIntent('planner', { title: 'c', parentIds: [] });
      claimedDone(t, c.id);
      const before = t.graphVersion;
      expect(t.cancelActiveIntents()).toEqual(['s1']);
      expect(t.nodes.find((n) => n.id === a.id)?.status).toBe('cancelled');
      expect(t.nodes.find((n) => n.id === b.id)?.status).toBe('cancelled');
      expect(t.nodes.find((n) => n.id === c.id)?.status).toBe('done');
      expect(t.graphVersion).toBe(before + 1);
    });

    function claimedDone(t: ExplorationTask, id: string) {
      t.claimIntent(id);
      t.endIntent(id, 'done');
    }
  });

  describe('planner bookkeeping', () => {
    it('never moves lastPlannedVersion past the graph version or backwards', () => {
      const t = make();
      t.addIntent('planner', { title: 'a', parentIds: [] });
      t.markPlanned(99);
      expect(t.lastPlannedVersion).toBe(t.graphVersion);
      t.markPlanned(0);
      expect(t.lastPlannedVersion).toBe(t.graphVersion);
    });

    it('adds usage and ignores nonsense amounts', () => {
      const t = make();
      t.recordUsage({ tokens: 120, turns: 3, plannerRounds: 1 });
      t.recordUsage({ tokens: 80.9, turns: -4, plannerFailures: Number.NaN });
      expect(t.usage).toEqual({ tokens: 200, turns: 3, plannerRounds: 1 });
    });

    it('still counts what was spent after the end, but plans nothing more', () => {
      const t = make();
      t.addIntent('planner', { title: 'a', parentIds: [] });
      t.end('stopped', 'user');
      t.recordUsage({ tokens: 10 });
      t.markPlanned(1);
      expect(t.usage).toEqual({ tokens: 10 });
      expect(t.lastPlannedVersion).toBe(0);
    });

    it('clears a run of planner failures after a good round', () => {
      const t = make();
      t.recordUsage({ plannerFailures: 2 });
      t.clearPlannerFailures();
      expect(t.usage.plannerFailures).toBe(0);
    });

    it('keeps the planner todos for the next round and refuses them after the end', () => {
      const t = make();
      t.setPlannerTodos([{ title: 'probe login', status: 'pending' }]);
      expect(t.plannerTodos).toHaveLength(1);
      t.end('stopped', 'user');
      expect(() => t.setPlannerTodos([])).toThrow('ended');
    });
  });
});
