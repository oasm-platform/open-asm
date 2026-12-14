import { ConflictError, ForbiddenError, NotFoundError } from '@/common/errors/domain.errors';
import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { ExplorationRepository } from '@/modules/agent-exploration/domain/exploration.repository';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import type { DataSource } from 'typeorm';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * The exploration graph against real Postgres.
 *
 * Proofs:
 *  1. The workspace flag gates `start`, and the partial unique index allows
 *     one running exploration per conversation.
 *  2. A lineage fallback is persisted as a `spawns` edge from the goal; a
 *     valid parent keeps its own edge.
 *  3. Concurrent `claimIntent` calls: exactly one wins, in one statement.
 *  4. Anchors disappear with their asset; the graph disappears with the
 *     conversation.
 *  5. Coverage counts distinct anchored assets against the workspace.
 *  6. Another workspace's assets, tasks and intents are refused.
 *  7. The optimistic task version, and the stale-claim sweep, work in SQL.
 */
describe('Exploration graph', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let dataSource: DataSource;
  let service: ExplorationService;
  let repo: ExplorationRepository;

  const cleanup = { workspaceIds: [] as string[], userIds: [] as string[] };
  let workspaceA: string;
  let workspaceB: string;
  let assetsA: string[];
  let assetsB: string[];
  const conversationIds: string[] = [];

  const newConversation = async (workspaceId: string, userId: string) => {
    const id = randomUUID();
    await dataSource.query(
      `INSERT INTO agent_conversations (id, "workspaceId", "llmConfigId", "createdBy")
       VALUES ($1, $2, $3, $4)`,
      [id, workspaceId, randomUUID(), userId],
    );
    conversationIds.push(id);
    return id;
  };

  const setEngine = (workspaceId: string, on: boolean) =>
    dataSource.query(
      `UPDATE workspaces
          SET settings = coalesce(settings, '{}'::jsonb)
                         || jsonb_build_object('agents', jsonb_build_object('explorationEngine', $2::boolean))
        WHERE id = $1`,
      [workspaceId, on],
    );
  const enable = (workspaceId: string) => setEngine(workspaceId, true);

  const createTargets = async (user: { cookie: string }, workspaceId: string, count: number) => {
    const stamp = Date.now();
    const values = Array.from({ length: count }, (_, i) => `e2e-explore-${stamp}-${i}.example.com`);
    await request(app.server)
      .post('/api/targets/bulk')
      .set('Cookie', user.cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: values.map((value) => ({ value, type: 'DOMAIN' })) })
      .expect(201);
    const rows: { id: string }[] = await dataSource.query(
      'SELECT id FROM assets WHERE "workspaceId" = $1 ORDER BY value',
      [workspaceId],
    );
    return rows.map((r) => r.id);
  };

  let userA: { userId: string; cookie: string };
  let userB: { userId: string; cookie: string };

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;
    service = app.app.get(ExplorationService, { strict: false });
    repo = app.app.get(ExplorationRepository, { strict: false });

    const a = await createUserWithWorkspace(app.server, 'explore-a');
    const b = await createUserWithWorkspace(app.server, 'explore-b');
    userA = a.user;
    userB = b.user;
    workspaceA = a.workspace.id;
    workspaceB = b.workspace.id;
    cleanup.workspaceIds.push(workspaceA, workspaceB);
    cleanup.userIds.push(userA.userId, userB.userId);

    assetsA = await createTargets(userA, workspaceA, 3);
    assetsB = await createTargets(userB, workspaceB, 1);
  });

  afterAll(async () => {
    for (const id of conversationIds) {
      await dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [id]);
    }
    await cleanupE2eData(dataSource, cleanup);
    await closeTestApp(app.app);
  });

  const begin = async (workspaceId = workspaceA, userId = userA.userId, extra = {}) => {
    const conversationId = await newConversation(workspaceId, userId);
    const started = await service.start({
      workspaceId,
      conversationId,
      createdBy: userId,
      goal: 'find the admin panels',
      ...extra,
    });
    return { ...started, conversationId };
  };

  it('refuses to start in a workspace where an admin turned the engine off', async () => {
    await setEngine(workspaceA, false);
    const conversationId = await newConversation(workspaceA, userA.userId);
    await expect(
      service.start({ workspaceId: workspaceA, conversationId, createdBy: userA.userId, goal: 'g' }),
    ).rejects.toThrow(ForbiddenError);
    await enable(workspaceA);
    await enable(workspaceB);
  });

  it('persists the task and its goal, and allows one running task per conversation', async () => {
    const { taskId, goalNodeId, conversationId } = await begin();

    const [task] = await dataSource.query(
      'SELECT status, "goalNodeId", "graphVersion", version FROM agent_exploration_tasks WHERE id = $1',
      [taskId],
    );
    expect(task).toMatchObject({ status: 'running', goalNodeId, version: 1 });
    expect(Number(task.graphVersion)).toBe(0);

    await expect(
      service.start({ workspaceId: workspaceA, conversationId, createdBy: userA.userId, goal: 'again' }),
    ).rejects.toThrow(ConflictError);

    await service.end({ workspaceId: workspaceA, taskId, status: 'stopped', reason: 'e2e' });
    await expect(
      service.start({ workspaceId: workspaceA, conversationId, createdBy: userA.userId, goal: 'again' }),
    ).resolves.toBeDefined();
  });

  it('rejects a conversation that belongs to another workspace', async () => {
    const conversationId = await newConversation(workspaceA, userA.userId);
    await expect(
      service.start({ workspaceId: workspaceB, conversationId, createdBy: userB.userId, goal: 'g' }),
    ).rejects.toThrow(NotFoundError);
  });

  it('persists the lineage fallback as an edge from the goal, and keeps a valid parent', async () => {
    const { taskId, goalNodeId } = await begin();

    const orphan = await service.dispatchIntent({
      workspaceId: workspaceA, taskId, title: 'probe /admin', parentIds: [randomUUID()],
    });
    expect(orphan.lineageFallback).toBe(true);
    const edges = await dataSource.query(
      'SELECT "fromId", "toId", kind FROM agent_exploration_edges WHERE "taskId" = $1',
      [taskId],
    );
    expect(edges).toEqual([{ fromId: goalNodeId, toId: orphan.intent.id, kind: 'spawns' }]);

    const claimed = await service.claimIntent({
      workspaceId: workspaceA, taskId, intentId: orphan.intent.id, expectedVersion: orphan.intent.version, claimedBy: 'e2e',
    });
    expect(claimed).not.toBeNull();
    const { node: fact } = await service.addFact({
      workspaceId: workspaceA, taskId, intentId: orphan.intent.id, title: 'login form at /admin',
    });
    const child = await service.dispatchIntent({
      workspaceId: workspaceA, taskId, title: 'try default credentials', parentIds: [fact.id],
    });
    expect(child.lineageFallback).toBe(false);

    const reloaded = await repo.load(taskId);
    expect(reloaded?.edges).toEqual(
      expect.arrayContaining([
        { fromId: goalNodeId, toId: orphan.intent.id, kind: 'spawns' },
        { fromId: orphan.intent.id, toId: fact.id, kind: 'yields' },
        { fromId: fact.id, toId: child.intent.id, kind: 'spawns' },
      ]),
    );
    expect(reloaded?.graphVersion).toBe(4);
  });

  it('lets exactly one of many concurrent claims win', async () => {
    const { taskId } = await begin();
    const { intent } = await service.dispatchIntent({ workspaceId: workspaceA, taskId, title: 'scan' });
    const [before] = await dataSource.query('SELECT "graphVersion" FROM agent_exploration_tasks WHERE id = $1', [taskId]);

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        service.claimIntent({
          workspaceId: workspaceA, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: `worker-${i}`,
        }),
      ),
    );
    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);

    const [row] = await dataSource.query(
      'SELECT status, "claimedBy", attempts, version FROM agent_exploration_nodes WHERE id = $1',
      [intent.id],
    );
    expect(row).toMatchObject({ status: 'claimed', claimedBy: winners[0]?.claimedBy, attempts: 1, version: 2 });
    const [after] = await dataSource.query('SELECT "graphVersion" FROM agent_exploration_tasks WHERE id = $1', [taskId]);
    expect(Number(after.graphVersion)).toBe(Number(before.graphVersion) + 1);
  });

  it('refuses a claim on a stale version, from another workspace, or after the end', async () => {
    const { taskId } = await begin();
    const { intent } = await service.dispatchIntent({ workspaceId: workspaceA, taskId, title: 'scan' });
    const base = { taskId, intentId: intent.id, claimedBy: 'e2e' };

    expect(await service.claimIntent({ ...base, workspaceId: workspaceB, expectedVersion: intent.version })).toBeNull();
    expect(await service.claimIntent({ ...base, workspaceId: workspaceA, expectedVersion: intent.version + 5 })).toBeNull();
    await service.end({ workspaceId: workspaceA, taskId, status: 'stopped', reason: 'e2e' });
    expect(await service.claimIntent({ ...base, workspaceId: workspaceA, expectedVersion: intent.version })).toBeNull();
  });

  it('removes an anchor with its asset, and counts coverage over distinct assets', async () => {
    const { taskId } = await begin();
    const first = await service.dispatchIntent({
      workspaceId: workspaceA, taskId, title: 'scan one', assetIds: [assetsA[0], assetsA[1]],
    });
    await service.dispatchIntent({ workspaceId: workspaceA, taskId, title: 'scan two', assetIds: [assetsA[1]] });

    let overview = await service.overview(workspaceA, taskId);
    expect(overview.coverage).toEqual({ anchoredAssets: 2, totalAssets: 3, ratio: 0.6667 });

    await dataSource.query('DELETE FROM assets WHERE id = $1', [assetsA[0]]);
    const anchors: { assetId: string }[] = await dataSource.query(
      'SELECT "assetId" FROM agent_exploration_anchors WHERE "nodeId" = $1',
      [first.intent.id],
    );
    expect(anchors.map((a) => a.assetId)).toEqual([assetsA[1]]);
    const [stillThere] = await dataSource.query('SELECT 1 AS ok FROM agent_exploration_nodes WHERE id = $1', [first.intent.id]);
    expect(stillThere).toBeDefined();

    overview = await service.overview(workspaceA, taskId);
    expect(overview.coverage).toEqual({ anchoredAssets: 1, totalAssets: 2, ratio: 0.5 });
  });

  it('keeps another workspace out', async () => {
    const { taskId, goalNodeId } = await begin();
    const result = await service.anchor({
      workspaceId: workspaceA, taskId, nodeId: goalNodeId, assetIds: [assetsB[0]],
    });
    expect(result).toEqual({ anchoredAssetIds: [], rejectedAssetIds: [assetsB[0]] });
    const [{ count }] = await dataSource.query(
      'SELECT count(*) FROM agent_exploration_anchors WHERE "assetId" = $1',
      [assetsB[0]],
    );
    expect(Number(count)).toBe(0);

    await expect(service.overview(workspaceB, taskId)).rejects.toThrow(NotFoundError);
    await expect(
      service.addHint({ workspaceId: workspaceB, taskId, title: 'sneaky' }),
    ).rejects.toThrow(NotFoundError);

    const intent = await service.dispatchIntent({ workspaceId: workspaceA, taskId, title: 'scan', assetIds: [assetsB[0], assetsA[2]] });
    expect(intent.anchoredAssetIds).toEqual([assetsA[2]]);
    expect(intent.rejectedAssetIds).toEqual([assetsB[0]]);
  });

  it('keeps anchors inside the scope frozen at start', async () => {
    const { taskId } = await begin(workspaceA, userA.userId, { scopeAssetIds: [assetsA[1], assetsB[0]] });
    const result = await service.dispatchIntent({
      workspaceId: workspaceA, taskId, title: 'scan', assetIds: [assetsA[1], assetsA[2]],
    });
    expect(result.anchoredAssetIds).toEqual([assetsA[1]]);
    expect(result.rejectedAssetIds).toEqual([assetsA[2]]);
    const overview = await service.overview(workspaceA, taskId);
    expect(overview.coverage).toEqual({ anchoredAssets: 1, totalAssets: 1, ratio: 1 });
  });

  it('loses an optimistic save when the task changed since it was loaded', async () => {
    const { taskId } = await begin();
    const first = await repo.load(taskId);
    const second = await repo.load(taskId);
    first?.addHint({ title: 'one' });
    second?.addHint({ title: 'two' });
    await repo.save(first!);
    await expect(repo.save(second!)).rejects.toThrow(ConflictError);
    const final = await repo.load(taskId);
    expect(final?.nodes.filter((n) => n.kind === 'hint').map((n) => n.title)).toEqual(['one']);
  });

  it('keeps every write when two workers record facts at the same time', async () => {
    const { taskId } = await begin();
    const ids: string[] = [];
    for (const title of ['a', 'b', 'c']) {
      const { intent } = await service.dispatchIntent({ workspaceId: workspaceA, taskId, title });
      await service.claimIntent({
        workspaceId: workspaceA, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: title,
      });
      ids.push(intent.id);
    }
    await Promise.all(
      ids.map((intentId, i) =>
        service.addFact({ workspaceId: workspaceA, taskId, intentId, title: `fact ${i}` }),
      ),
    );
    const [{ count }] = await dataSource.query(
      `SELECT count(*) FROM agent_exploration_nodes WHERE "taskId" = $1 AND kind = 'fact'`,
      [taskId],
    );
    expect(Number(count)).toBe(3);
  });

  it('sweeps claims with no live worker back to open, or to failed past the attempt limit', async () => {
    const { taskId } = await begin();
    const open = await service.dispatchIntent({ workspaceId: workspaceA, taskId, title: 'first try' });
    const tired = await service.dispatchIntent({ workspaceId: workspaceA, taskId, title: 'third try' });
    for (const { intent } of [open, tired]) {
      await service.claimIntent({
        workspaceId: workspaceA, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: 'gone',
      });
    }
    await dataSource.query(
      `UPDATE agent_exploration_nodes SET "claimedAt" = now() - interval '1 hour' WHERE id = ANY($1)`,
      [[open.intent.id, tired.intent.id]],
    );
    await dataSource.query('UPDATE agent_exploration_nodes SET attempts = 3 WHERE id = $1', [tired.intent.id]);

    const swept = await service.requeueStaleIntents({ claimedBefore: new Date(Date.now() - 60_000), maxAttempts: 3 });
    expect(swept).toEqual([
      expect.objectContaining({ taskId, workspaceId: workspaceA, requeued: 1, failed: 1 }),
    ]);

    const rows: { id: string; status: string; claimedBy: string | null }[] = await dataSource.query(
      'SELECT id, status, "claimedBy" FROM agent_exploration_nodes WHERE id = ANY($1)',
      [[open.intent.id, tired.intent.id]],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(open.intent.id)).toMatchObject({ status: 'open', claimedBy: null });
    expect(byId.get(tired.intent.id)).toMatchObject({ status: 'failed', claimedBy: null });
    expect((await repo.listOpenIntents(taskId, 10)).map((i) => i.id)).toEqual([open.intent.id]);
  });

  it('removes the whole graph with its conversation', async () => {
    const { taskId, conversationId } = await begin();
    const { intent } = await service.dispatchIntent({
      workspaceId: workspaceA, taskId, title: 'scan', assetIds: [assetsA[2]],
    });
    await dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [conversationId]);
    for (const [table, column, value] of [
      ['agent_exploration_tasks', 'id', taskId],
      ['agent_exploration_nodes', 'taskId', taskId],
      ['agent_exploration_edges', 'taskId', taskId],
      ['agent_exploration_anchors', 'nodeId', intent.id],
    ]) {
      const [{ count }] = await dataSource.query(`SELECT count(*) FROM ${table} WHERE "${column}" = $1`, [value]);
      expect(Number(count)).toBe(0);
    }
  });
});
