import { DEFAULT_BUDGET } from '../domain/budget';
import { ExplorationTask } from '../domain/exploration-task.aggregate';
import { nodeToRow, taskToRow, toSnapshot } from './exploration.mapper';

const task = () => {
  const t = ExplorationTask.start({
    id: 't1',
    conversationId: 'c1',
    workspaceId: 'w1',
    createdBy: 'u1',
    goal: 'find admin panels',
    scopeAssetIds: ['a1'],
  });
  t.addIntent('planner', { title: 'scan', parentIds: [], summary: 's', data: { k: 1 } });
  return t;
};

describe('exploration mapper', () => {
  it('maps a task to its row', () => {
    const t = task();
    expect(taskToRow(t)).toMatchObject({
      id: 't1',
      conversationId: 'c1',
      workspaceId: 'w1',
      createdBy: 'u1',
      status: 'running',
      goalNodeId: t.goal.id,
      graphVersion: 1,
      lastPlannedVersion: 0,
      plannerTodos: [],
      budget: DEFAULT_BUDGET,
      usage: {},
      maxWorkers: 3,
      endReason: null,
      endedAt: null,
    });
  });

  it('maps a node to its row with defaults for the optional parts', () => {
    const goal = task().goal;
    expect(nodeToRow({ ...goal, summary: undefined, data: undefined })).toMatchObject({
      id: goal.id,
      taskId: 't1',
      kind: 'goal',
      summary: '',
      data: {},
      subagentId: null,
      vulnerabilityId: null,
      claimedBy: null,
      claimedAt: null,
      attempts: 0,
      version: 1,
    });
  });

  it('rebuilds a snapshot from rows, nodes in the given order', () => {
    const t = task();
    const snapshot = toSnapshot(
      { ...taskToRow(t), version: 4, startedAt: new Date(1), createdAt: new Date(1), updatedAt: new Date(1) },
      t.nodes.map((n) => ({ ...nodeToRow(n), createdAt: n.createdAt as Date })),
      t.edges.map((e) => ({ ...e, taskId: 't1' })),
    );
    expect(snapshot.version).toBe(4);
    expect(snapshot.nodes.map((n) => n.kind)).toEqual(['goal', 'intent']);
    expect(snapshot.nodes[1]).toMatchObject({ summary: 's', data: { k: 1 }, status: 'open' });
    expect(snapshot.edges).toEqual(t.edges);
    expect(ExplorationTask.restore(snapshot).scopeAssetIds).toEqual(['a1']);
  });

  it('turns a null vulnerability link into an absent one', () => {
    const t = task();
    const snapshot = toSnapshot(
      { ...taskToRow(t), version: 1, startedAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
      [{ ...nodeToRow(t.goal), createdAt: new Date() }],
      [],
    );
    expect(snapshot.nodes[0].vulnerabilityId).toBeUndefined();
  });
});
