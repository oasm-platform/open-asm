import { ConflictError, ForbiddenError, NotFoundError } from '@/common/errors/domain.errors';
import { DEFAULT_BUDGET, DEFAULT_MAX_WORKERS } from './budget';
import { ExplorationTask } from './exploration-task.aggregate';

const start = (extra: { scopeAssetIds?: string[] } = {}) =>
  ExplorationTask.start({
    id: 't1',
    conversationId: 'c1',
    workspaceId: 'w1',
    createdBy: 'u1',
    goal: 'find admin panels',
    ...extra,
  });

describe('ExplorationTask persistence state', () => {
  it('starts unsaved with the default budget and worker limit', () => {
    const t = start();
    expect(t.version).toBe(0);
    expect(t.lastPlannedVersion).toBe(0);
    expect(t.maxWorkers).toBe(DEFAULT_MAX_WORKERS);
    expect(t.budget).toEqual(DEFAULT_BUDGET);
    expect(t.plannerTodos).toEqual([]);
    expect(t.usage).toEqual({});
    expect(t.endedAt).toBeNull();
    expect(t.goal.createdAt).toBeInstanceOf(Date);
  });

  it('keeps the scope snapshot on the goal node', () => {
    expect(start().scopeAssetIds).toBeNull();
    expect(start({ scopeAssetIds: ['a1', 'a2'] }).scopeAssetIds).toEqual(['a1', 'a2']);
  });

  it('stores summary and data on nodes written by workers and operators', () => {
    const t = start();
    const intent = t.addIntent('planner', { title: 'scan', parentIds: [], summary: 'why' });
    expect(intent.summary).toBe('why');
    t.claimIntent(intent.id, 'instance-1');
    const fact = t.addFact(intent.id, { title: 'port 80', summary: 'open', data: { port: 80 } });
    expect(fact).toMatchObject({ summary: 'open', data: { port: 80 } });
    expect(t.addHint({ title: 'try admin', summary: 'from operator' }).summary).toBe('from operator');
  });

  it('records who claimed an intent and how many times', () => {
    const t = start();
    const intent = t.addIntent('planner', { title: 'scan', parentIds: [] });
    const claimed = t.claimIntent(intent.id, 'instance-1');
    expect(claimed).toMatchObject({ status: 'claimed', claimedBy: 'instance-1', attempts: 1 });
    expect(claimed.claimedAt).toBeInstanceOf(Date);
  });

  it('stamps the end time', () => {
    const t = start();
    t.end('exhausted', 'nothing left');
    expect(t.endedAt).toBeInstanceOf(Date);
  });

  it('rebuilds from a persisted snapshot without recording events', () => {
    const t = start();
    const intent = t.addIntent('planner', { title: 'scan', parentIds: [] });
    const restored = ExplorationTask.restore({
      id: t.id,
      conversationId: t.conversationId,
      workspaceId: t.workspaceId,
      createdBy: t.createdBy,
      status: 'running',
      endReason: null,
      graphVersion: t.graphVersion,
      lastPlannedVersion: 1,
      plannerTodos: [{ content: 'x' }],
      budget: DEFAULT_BUDGET,
      usage: { tokens: 5 },
      maxWorkers: 2,
      version: 7,
      startedAt: new Date(0),
      endedAt: null,
      nodes: t.nodes,
      edges: t.edges,
    });
    expect(restored.version).toBe(7);
    expect(restored.maxWorkers).toBe(2);
    expect(restored.nodes).toHaveLength(2);
    expect(restored.pullEvents()).toEqual([]);
    expect(restored.claimIntent(intent.id).status).toBe('claimed');
  });

  it('refuses writes with domain errors that carry their kind', () => {
    const t = start();
    expect(() => t.addIntent('worker', { title: 'x', parentIds: [] })).toThrow(ForbiddenError);
    expect(() => t.claimIntent('missing')).toThrow(NotFoundError);
    t.end('stopped', 'user');
    expect(() => t.addIntent('planner', { title: 'x', parentIds: [] })).toThrow(ConflictError);
  });
});
