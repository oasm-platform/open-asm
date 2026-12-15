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
  t.recordRunResult(
    's1',
    {
      outcome: 'done',
      summary: 'why',
      facts: [],
      candidates: [{ title: 'XSS', evidence: 'alert', assetIds: ['a1'], class: 'CWE-79' }],
      openQuestions: [],
    },
    { parentNodeIds: [], upstreamSubagentIds: [] },
  );
  return t;
};

describe('exploration mapper', () => {
  it('maps a task to exactly the columns of the schema', () => {
    const t = task();
    expect(taskToRow(t)).toEqual({
      id: 't1',
      conversationId: 'c1',
      workspaceId: 'w1',
      createdBy: 'u1',
      status: 'running',
      goalNodeId: t.goal.id,
      graphVersion: 1,
      endReason: null,
      startedAt: t.startedAt,
      endedAt: null,
    });
  });

  it('maps a node to exactly the columns of the schema, with defaults for the optional parts', () => {
    const goal = task().goal;
    expect(nodeToRow({ ...goal, summary: undefined, data: undefined })).toEqual({
      id: goal.id,
      taskId: 't1',
      kind: 'goal',
      title: 'find admin panels',
      summary: '',
      data: {},
      actor: 'system',
      subagentId: null,
      vulnerabilityId: null,
      status: null,
      createdAt: goal.createdAt,
    });
  });

  it('carries the candidate status and the run that wrote a node', () => {
    const candidate = task().nodes.find((n) => n.kind === 'candidate');
    expect(candidate && nodeToRow(candidate)).toMatchObject({
      kind: 'candidate',
      status: 'open',
      subagentId: 's1',
      summary: 'alert',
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
    expect(snapshot.nodes.map((n) => n.kind)).toEqual(['goal', 'fact', 'candidate']);
    expect(snapshot.nodes[2]).toMatchObject({ summary: 'alert', status: 'open', subagentId: 's1' });
    expect(snapshot.edges).toEqual(t.edges);
    expect(Object.keys(snapshot).sort()).toEqual(
      ['conversationId', 'createdBy', 'edges', 'endReason', 'endedAt', 'graphVersion', 'id', 'nodes', 'startedAt', 'status', 'version', 'workspaceId'],
    );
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
