import { ConflictError } from '@/common/errors/domain.errors';
import { QueryFailedError } from 'typeorm';
import { ExplorationTask } from '../domain/exploration-task.aggregate';
import { nodeToRow, taskToRow } from './exploration.mapper';
import { TypeOrmExplorationRepository } from './typeorm-exploration.repository';

const start = () =>
  ExplorationTask.start({ id: 't1', conversationId: 'c1', workspaceId: 'w1', createdBy: 'u1', goal: 'g' });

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
      t.addIntent('planner', { title: 'scan', parentIds: [] });
      const { repo } = setup(stored(t, 5));
      const loaded = await repo.load('t1');
      expect(loaded?.version).toBe(5);
      expect(loaded?.nodes.map((n) => n.kind)).toEqual(['goal', 'intent']);
      expect(loaded?.edges).toHaveLength(1);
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
      task.addIntent('planner', { title: 'x', parentIds: [] });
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
      const intent = loaded.addIntent('planner', { title: 'scan', parentIds: [] });
      await repo.save(loaded);

      expect(manager.update.mock.calls[0][0].name).toBe('AgentExplorationTask');
      expect(manager.update.mock.calls[0][1]).toEqual({ id: 't1', version: 3 });
      expect(manager.update.mock.calls[0][2]).toMatchObject({ graphVersion: 1, status: 'running' });
      expect(kinds(manager.insert.mock.calls)).toEqual(['AgentExplorationNode', 'AgentExplorationEdge']);
      expect(manager.insert.mock.calls[0][1]).toEqual([expect.objectContaining({ id: intent.id })]);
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

    it('guards a changed intent with its own version', async () => {
      const t = start();
      const intent = t.addIntent('planner', { title: 'scan', parentIds: [] });
      const { repo, manager } = setup(stored(t, 2));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      loaded.claimIntent(intent.id, 'instance-1');
      await repo.save(loaded);

      const nodeUpdate = manager.update.mock.calls.find(([entity]) => entity.name === 'AgentExplorationNode');
      expect(nodeUpdate?.[1]).toEqual({ id: intent.id, version: 1 });
      expect(nodeUpdate?.[2]).toMatchObject({ status: 'claimed', claimedBy: 'instance-1', attempts: 1 });
      expect(loaded.nodes.find((n) => n.id === intent.id)?.version).toBe(2);
    });

    it('throws ConflictError when a changed intent moved on', async () => {
      const t = start();
      const intent = t.addIntent('planner', { title: 'scan', parentIds: [] });
      const { repo, manager } = setup(stored(t, 2));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      loaded.claimIntent(intent.id);
      manager.update.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 });
      await expect(repo.save(loaded)).rejects.toThrow(ConflictError);
    });

    it('writes anchors in the same transaction, ignoring repeats', async () => {
      const t = start();
      const { repo, manager, dataSource } = setup(stored(t, 1));
      const loaded = (await repo.load('t1')) as ExplorationTask;
      const intent = loaded.addIntent('planner', { title: 'scan', parentIds: [] });
      await repo.save(loaded, {
        anchors: [
          { nodeId: intent.id, assetId: 'a1' },
          { nodeId: intent.id, assetId: 'a2' },
        ],
      });
      const [sql, params] = manager.query.mock.calls[0];
      expect(sql).toContain('INSERT INTO agent_exploration_anchors');
      expect(sql).toContain('ON CONFLICT DO NOTHING');
      expect(params).toEqual([[intent.id, intent.id], ['a1', 'a2'], ['t1', 't1']]);
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('claimIntent', () => {
    const input = { workspaceId: 'w1', taskId: 't1', intentId: 'i1', expectedVersion: 1, claimedBy: 'inst' };

    it('returns null when the compare-and-set matched nothing', async () => {
      const { repo, dataSource } = setup();
      dataSource.query.mockResolvedValue([]);
      expect(await repo.claimIntent(input)).toBeNull();
    });

    it('reads a deadlock as a lost claim, since another writer holds the intent', async () => {
      const { repo, dataSource } = setup();
      dataSource.query.mockRejectedValue(new QueryFailedError('update', [], { code: '40P01' } as never));
      expect(await repo.claimIntent(input)).toBeNull();
    });

    it('claims with one statement that checks status and version', async () => {
      const { repo, dataSource } = setup();
      const claimedAt = new Date();
      dataSource.query.mockResolvedValue([
        { id: 'i1', taskId: 't1', title: 'scan', claimedBy: 'inst', claimedAt, attempts: 1, version: 2, graphVersion: '9' },
      ]);
      const claimed = await repo.claimIntent(input);
      expect(claimed).toEqual({ id: 'i1', taskId: 't1', title: 'scan', claimedBy: 'inst', claimedAt, attempts: 1, version: 2, graphVersion: 9 });
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toMatch(/n\.status = 'open'/);
      expect(sql).toMatch(/n\.version = \$5/);
      expect(sql).toMatch(/t\.status = 'running'/);
      expect(params).toEqual(['t1', 'i1', 'w1', 'inst', 1]);
    });
  });

  it('lists the frontier oldest first', async () => {
    const { repo, repos } = setup();
    repos.AgentExplorationNode.find?.mockResolvedValue([{ id: 'i1', title: 'x', version: 1 }]);
    expect(await repo.listOpenIntents('t1', 5)).toEqual([{ id: 'i1', title: 'x', version: 1 }]);
    expect(repos.AgentExplorationNode.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { taskId: 't1', kind: 'intent', status: 'open' },
        order: { createdAt: 'ASC', id: 'ASC' },
        take: 5,
      }),
    );
  });

  it('skips a requeue sweep that hit a deadlock; the next sweep does it', async () => {
    const { repo, dataSource } = setup();
    dataSource.query.mockRejectedValue(new QueryFailedError('update', [], { code: '40001' } as never));
    expect(await repo.requeueStaleIntents({ claimedBefore: new Date(), maxAttempts: 3 })).toEqual([]);
  });

  it('requeues stale claims and reports each affected task', async () => {
    const { repo, dataSource } = setup();
    dataSource.query.mockResolvedValue([
      { taskId: 't1', workspaceId: 'w1', graphVersion: '4', requeued: '2', failed: '1' },
    ]);
    const before = new Date();
    expect(await repo.requeueStaleIntents({ claimedBefore: before, maxAttempts: 3 })).toEqual([
      { taskId: 't1', workspaceId: 'w1', graphVersion: 4, requeued: 2, failed: 1 },
    ]);
    expect(dataSource.query.mock.calls[0][1]).toEqual([before, 3]);
  });

  it('counts the assets anchored to intents', async () => {
    const { repo, dataSource } = setup();
    dataSource.query.mockResolvedValue([{ anchored: '7' }]);
    expect(await repo.coverage('t1')).toEqual({ anchoredAssets: 7 });
  });

  it('checks the conversation against its workspace', async () => {
    const { repo, dataSource } = setup();
    dataSource.query.mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([]);
    expect(await repo.conversationInWorkspace('c1', 'w1')).toBe(true);
    expect(await repo.conversationInWorkspace('c1', 'w2')).toBe(false);
  });
});
