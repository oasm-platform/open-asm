import { ConflictError } from '@/common/errors/domain.errors';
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
  it('starts unsaved, running and without the fields of the retired planner engine', () => {
    const t = start();
    expect(t.version).toBe(0);
    expect(t.endedAt).toBeNull();
    expect(t.goal.createdAt).toBeInstanceOf(Date);
    const bag = t as unknown as Record<string, unknown>;
    for (const gone of ['budget', 'usage', 'maxWorkers', 'lastPlannedVersion', 'plannerTodos']) {
      expect(bag[gone]).toBeUndefined();
    }
  });

  it('keeps the scope snapshot on the goal node', () => {
    expect(start().scopeAssetIds).toBeNull();
    expect(start({ scopeAssetIds: ['a1', 'a2'] }).scopeAssetIds).toEqual(['a1', 'a2']);
  });

  it('stores summary and data on nodes written by workers and operators', () => {
    const t = start();
    t.recordRunResult(
      's1',
      {
        outcome: 'done',
        summary: 'why',
        facts: [{ value: 'port 80', assetIds: [] }],
        candidates: [],
        openQuestions: [],
      },
      { parentNodeIds: [], upstreamSubagentIds: [] },
    );
    const result = t.nodes.find((n) => n.data?.result === true);
    expect(result?.summary).toBe('why');
    expect(t.addHint({ title: 'try admin', summary: 'from operator', data: { k: 1 } })).toMatchObject({
      summary: 'from operator',
      data: { k: 1 },
    });
  });

  it('stamps the end time', () => {
    const t = start();
    t.end('exhausted', 'nothing left');
    expect(t.endedAt).toBeInstanceOf(Date);
  });

  it('rebuilds from a persisted snapshot without recording events', () => {
    const t = start();
    t.recordRunResult(
      's1',
      { outcome: 'done', summary: 'x', facts: [], candidates: [{ title: 'XSS', assetIds: [] }], openQuestions: [] },
      { parentNodeIds: [], upstreamSubagentIds: [] },
    );
    const restored = ExplorationTask.restore({
      id: t.id,
      conversationId: t.conversationId,
      workspaceId: t.workspaceId,
      createdBy: t.createdBy,
      status: 'running',
      endReason: null,
      graphVersion: t.graphVersion,
      version: 7,
      startedAt: new Date(0),
      endedAt: null,
      nodes: t.nodes,
      edges: t.edges,
    });
    expect(restored.version).toBe(7);
    expect(restored.nodes).toHaveLength(t.nodes.length);
    expect(restored.pullEvents()).toEqual([]);
    expect(Object.keys(restored).sort()).not.toEqual(expect.arrayContaining(['budget', 'usage']));
    // A restored task still dedupes by the signatures it was saved with
    const out = restored.recordRunResult(
      's2',
      { outcome: 'done', summary: 'y', facts: [], candidates: [{ title: 'XSS', assetIds: [] }], openQuestions: [] },
      { parentNodeIds: [], upstreamSubagentIds: [] },
    );
    expect(out.candidates[0].duplicate).toBe(true);
  });

  it('refuses a write after the end with a domain error that carries its kind', () => {
    const t = start();
    t.end('stopped', 'user');
    expect(() => t.end('failed', 'again')).toThrow(ConflictError);
  });
});
