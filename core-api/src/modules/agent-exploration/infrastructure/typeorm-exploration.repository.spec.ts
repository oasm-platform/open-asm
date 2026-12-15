import { ConflictError } from '@/common/errors/domain.errors';
import { QueryFailedError } from 'typeorm';
import { ExplorationTask } from '../domain/exploration-task.aggregate';
import { nodeToRow, taskToRow } from './exploration.mapper';
import { TypeOrmExplorationRepository } from './typeorm-exploration.repository';

const start = () =>
  ExplorationTask.start({ id: 't1', conversationId: 'c1', workspaceId: 'w1', createdBy: 'u1', goal: 'g' });

const links = { parentNodeIds: [], upstreamSubagentIds: [] };
const result = (extra: { candidates?: Array<{ title: string }> } = {}) => ({
  outcome: 'done' as const,
  summary: 'ran',
  facts: [],
  candidates: [],
  openQuestions: [],
  ...extra,
});

/** What the database would hold for a task, as the repositories return it */
function stored(task: ExplorationTask, version = 3) {
  const now = new Date();
  return {
    task: { ...taskToRow(task), version, startedAt: now, createdAt: now, updatedAt: now },
    nodes: task.nodes.map((n) => ({ ...nodeToRow(n), createdAt: n.createdAt ?? now })),
    edges: task.edges.map((e) => ({ ...e, taskId: task.id })),
  };
}

function setup(rows?: ReturnType<typeof stored>) {
  const manager = {
    insert: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    query: jest.fn().mockResolvedValue([]),
  };
  const repos: Record<string, { findOne?: jest.Mock; find?: jest.Mock }> = {
    AgentExplorationTask: { findOne: jest.fn().mockResolvedValue(rows?.task ?? null) },
    AgentExplorationNode: { find: jest.fn().mockResolvedValue(rows?.nodes ?? []) },
    AgentExplorationEdge: { find: jest.fn().mockResolvedValue(rows?.edges ?? []) },
  };
  const dataSource = {
    transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) => cb(manager)),
    getRepository: jest.fn((entity: { name: string }) => repos[entity.name]),
    query: jest.fn().mockResolvedValue([]),
  };
  const repo = new TypeOrmExplorationRepository(dataSource as never);
  return { repo, manager, dataSource, repos };
}

const kinds = (calls: unknown[][]) => calls.map(([entity]) => (entity as { name: string }).name);

describe('TypeOrmExplorationRepository', () => {
  describe('load', () => {
    it('returns null for an unknown task', async () => {
      expect(await setup().repo.load('t1')).toBeNull();
    });

    it('rebuilds the aggregate with its graph', async () => {
      const t = start();
      t.recordRunResult('s1', result({ candidates: [{ title: 'XSS' }] }), links);
      const { repo } = setup(stored(t, 5));
      const loaded = await repo.load('t1');
      expect(loaded?.version).toBe(5);
      expect(loaded?.nodes.map((n) => n.kind)).toEqual(['goal', 'fact', 'candidate']);
      expect(loaded?.edges).toHaveLength(2);
    });
  });

  describe('save', () => {
    it('inserts a new task with its goal, at version 1', async () => {
      const t = start();
      const { repo, manager } = setup();
      await repo.save(t);
      expect(kinds(manager.insert.mock.calls)).toEqual(['AgentExplorationTask', 'AgentExplorationNode']);
      expect(manager.insert.mock.calls[0][1]).toMatchObject({ id: 't1', version: 1 });
      expect(t.version).toBe(1);
    });

    it('writes none of the columns of the retired planner engine', async () => {
      const t = start();
      const { repo, manager } = setup();
      await repo.save(t);
      const row = manager.insert.mock.calls[0][1] as Record<string, unknown>;
      for (const gone of ['budget', 'usage', 'maxWorkers', 'lastPlannedVersion', 'plannerTodos']) {
        expect(row).not.toHaveProperty(gone);
      }
      const node = manager.insert.mock.calls[1][1][0] as Record<string, unknown>;
      for (const gone of ['claimedBy', 'claimedAt', 'attempts', 'version']) {
        expect(node).not.toHaveProperty(gone);
      }
    });

    it('turns a second running exploration in a conversation into a ConflictError', async () => {
      const unique = new QueryFailedError('insert', [], {
        code: '23505',
        constraint: 'UQ_agent_exploration_tasks_running_conversation',
      } as never);
      const { repo, manager } = setup();
      manager.insert.mockRejectedValueOnce(unique);
      await expect(repo.save(start())).rejects.toThrow(ConflictError);
    });

    it('turns a deadlock between two writers of the task into a ConflictError, so the write is retried', async () => {
      const deadlock = new QueryFailedError('update', [], { code: '40P01' } as never);
      const { repo, manager } = setup(stored(start()));
      const task = (await repo.load('t1'))!;
      task.addHint({ title: 'h' });
      manager.update.mockRejectedValueOnce(deadlock);
      await expect(repo.save(task)).rejects.toThrow(ConflictError);
    });

    it('does not hide other insert failures', async () => {
      const { repo, manager } = setup();
      manager.insert.mockRejectedValueOnce(new Error('boom'));
      await expect(repo.save(start())).rejects.toThrow('boom');
    });

    it('writes only what changed since the load, guarded by the task version', async () => {
      const t = start();
      const { repo, manager } = setup(stored(t, 3));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      loaded.recordRunResult('s1', result(), links);
      await repo.save(loaded);

      expect(manager.update.mock.calls[0][0].name).toBe('AgentExplorationTask');
      expect(manager.update.mock.calls[0][1]).toEqual({ id: 't1', version: 3 });
      expect(manager.update.mock.calls[0][2]).toMatchObject({ graphVersion: 1, status: 'running' });
      expect(kinds(manager.insert.mock.calls)).toEqual(['AgentExplorationNode', 'AgentExplorationEdge']);
      expect(manager.insert.mock.calls[0][1]).toEqual([expect.objectContaining({ kind: 'fact', subagentId: 's1' })]);
      expect(loaded.version).toBe(4);

      // A second save of the same aggregate must not insert the node again
      manager.insert.mockClear();
      await repo.save(loaded);
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it('throws ConflictError when the task changed since it was loaded', async () => {
      const t = start();
      const { repo, manager } = setup(stored(t, 3));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      manager.update.mockResolvedValueOnce({ affected: 0 });
      loaded.addHint({ title: 'h' });
      await expect(repo.save(loaded)).rejects.toThrow(ConflictError);
      expect(loaded.version).toBe(3);
    });

    it('writes the status of a candidate that was judged, under the task version alone', async () => {
      const t = start();
      t.recordRunResult('raiser', result({ candidates: [{ title: 'XSS' }] }), links);
      t.recordRunResult('verifier', result(), links);
      const candidate = t.nodes.find((n) => n.kind === 'candidate')!;
      const { repo, manager } = setup(stored(t, 2));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      loaded.applyVerdict(candidate.id, { status: 'confirmed', evidence: 'yes' }, 'verifier');
      await repo.save(loaded);

      const nodeUpdate = manager.update.mock.calls.find(([entity]) => entity.name === 'AgentExplorationNode');
      expect(nodeUpdate?.[1]).toEqual({ id: candidate.id });
      expect(nodeUpdate?.[2]).toEqual({ status: 'confirmed' });
      expect(manager.update.mock.calls.filter(([entity]) => entity.name === 'AgentExplorationNode')).toHaveLength(1);
      // The Confirmed fact that keeps the evidence, and the edges around it
      expect(kinds(manager.insert.mock.calls)).toEqual(['AgentExplorationNode', 'AgentExplorationEdge']);
      expect(manager.insert.mock.calls[0][1]).toEqual([
        expect.objectContaining({ kind: 'fact', title: 'Confirmed: XSS', summary: 'yes', subagentId: 'verifier' }),
      ]);
    });

    it('does not rewrite a candidate whose status did not change', async () => {
      const t = start();
      t.recordRunResult('raiser', result({ candidates: [{ title: 'XSS' }] }), links);
      const { repo, manager } = setup(stored(t, 2));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      loaded.addHint({ title: 'h' });
      await repo.save(loaded);
      expect(manager.update.mock.calls.filter(([entity]) => entity.name === 'AgentExplorationNode')).toHaveLength(0);
    });

    it('writes anchors in the same transaction, ignoring repeats', async () => {
      const t = start();
      const { repo, manager, dataSource } = setup(stored(t, 1));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      const fact = loaded.addHint({ title: 'x' });
      await repo.save(loaded, {
        anchors: [
          { nodeId: fact.id, assetId: 'a1' },
          { nodeId: fact.id, assetId: 'a2' },
        ],
      });
      const [sql, params] = manager.query.mock.calls[0];
      expect(sql).toContain('INSERT INTO agent_exploration_anchors');
      expect(sql).toContain('ON CONFLICT DO NOTHING');
      expect(params).toEqual([[fact.id, fact.id], ['a1', 'a2'], ['t1', 't1']]);
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });
  });

  it('has no claim, frontier or requeue statements any more', () => {
    const { repo } = setup();
    const bag = repo as unknown as Record<string, unknown>;
    for (const gone of ['claimIntent', 'listOpenIntents', 'requeueStaleIntents', 'listClaimedIntents', 'taskStatus']) {
      expect(bag[gone]).toBeUndefined();
    }
  });

  it('lists the distinct assets anchored to facts, candidates and findings', async () => {
    const { repo, dataSource } = setup();
    dataSource.query.mockResolvedValue([{ assetId: 'a1' }, { assetId: 'a2' }]);
    expect(await repo.anchoredAssetIds('t1')).toEqual(['a1', 'a2']);
    const [sql, params] = dataSource.query.mock.calls[0];
    expect(sql).toContain('DISTINCT');
    expect(sql).toContain("n.kind IN ('fact', 'candidate', 'finding')");
    expect(params).toEqual(['t1']);
  });

  describe('anchorCells', () => {
    it('counts anchors per asset, run and kind for the whole task', async () => {
      const { repo, dataSource } = setup();
      dataSource.query.mockResolvedValue([
        { assetId: 'a1', subagentId: 's1', kind: 'fact', nodes: '2' },
        { assetId: 'a1', subagentId: null, kind: 'candidate', nodes: '1' },
      ]);
      expect(await repo.anchorCells('t1')).toEqual([
        { assetId: 'a1', subagentId: 's1', kind: 'fact', nodes: 2 },
        { assetId: 'a1', subagentId: null, kind: 'candidate', nodes: 1 },
      ]);
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toContain('GROUP BY');
      expect(params).toEqual(['t1', null]);
    });

    it('narrows to the requested assets', async () => {
      const { repo, dataSource } = setup();
      await repo.anchorCells('t1', ['a1', 'a2']);
      expect(dataSource.query.mock.calls[0][1]).toEqual(['t1', ['a1', 'a2']]);
    });
  });

  it('lists the running tasks with their conversation, so a sweep reads only that conversation\'s runs', async () => {
    const { repo, repos } = setup();
    repos.AgentExplorationTask.find = jest.fn().mockResolvedValue([{ id: 't1', workspaceId: 'w1', conversationId: 'c1' }]);
    await expect(repo.listRunningTasks()).resolves.toEqual([{ taskId: 't1', workspaceId: 'w1', conversationId: 'c1' }]);
    expect(repos.AgentExplorationTask.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'running' }, select: { id: true, workspaceId: true, conversationId: true } }),
    );
  });

  it('checks the conversation against its workspace', async () => {
    const { repo, dataSource } = setup();
    dataSource.query.mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([]);
    expect(await repo.conversationInWorkspace('c1', 'w1')).toBe(true);
    expect(await repo.conversationInWorkspace('c1', 'w2')).toBe(false);
  });
});
