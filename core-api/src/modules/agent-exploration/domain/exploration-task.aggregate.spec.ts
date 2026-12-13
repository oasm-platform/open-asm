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
});
