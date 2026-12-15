import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import {
  ExplorationService,
  type RunLinks,
  type SubagentResultInput,
  type VerdictStatus,
} from '@/modules/agent-exploration/application/exploration.service';
import { ExplorationRepository } from '@/modules/agent-exploration/domain/exploration.repository';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import type { DataSource } from 'typeorm';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

interface NodeRow {
  id: string;
  kind: string;
  title: string;
  status: string | null;
  actor: string;
  subagentId: string | null;
  vulnerabilityId: string | null;
  data: Record<string, unknown>;
}

interface EdgeRow {
  fromId: string;
  toId: string;
  kind: string;
}

/**
 * The exploration graph against real Postgres, through ExplorationService and
 * ExplorationRepository (no LLM, no agents module).
 *
 * Proofs:
 *  1. A conversation has one running task (partial unique index); an ended
 *     one frees the slot, and another workspace's conversation is refused.
 *  2. recordRunResult is idempotent per run, also for two concurrent
 *     identical calls (exactly one changed), and parallel runs are all kept.
 *  3. Lineage: a missing parent falls back to the goal, a valid parent and an
 *     upstream run each get a derived_from edge.
 *  4. A fact key and a candidate signature are one node across runs; the
 *     later run only gets a derived_from edge.
 *  5. A verdict comes from a run other than the candidate's own; ruled_out
 *     writes the "Ruled out" fact and a verifies edge and is final.
 *  6. A finding confirms a candidate only for a different run and only with
 *     an evidence_checked verdict; proveGoal enforces Q16.
 *  7. An ended task takes only hints.
 *  8. Optimistic save conflicts, cross-workspace refusal, frozen scope and
 *     the coverage counts hold in SQL.
 *  9. The graph goes with its conversation, anchors with their asset.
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
  let userA: { userId: string; cookie: string };
  let userB: { userId: string; cookie: string };
  const conversationIds: string[] = [];

  const rows = <T>(sql: string, params: unknown[] = []): Promise<T[]> =>
    dataSource.query<T[]>(sql, params);
  const count = async (sql: string, params: unknown[]): Promise<number> => {
    const [row] = await rows<{ n: string }>(sql, params);
    return Number(row.n);
  };
  const nodesOf = (taskId: string) =>
    rows<NodeRow>(
      'SELECT id, kind, title, status, actor, "subagentId", "vulnerabilityId", data FROM agent_exploration_nodes WHERE "taskId" = $1 ORDER BY "createdAt", id',
      [taskId],
    );
  const edgesOf = (taskId: string) =>
    rows<EdgeRow>('SELECT "fromId", "toId", kind FROM agent_exploration_edges WHERE "taskId" = $1', [taskId]);
  const statusOf = async (taskId: string, nodeId: string) => {
    const [node] = await rows<{ status: string | null }>(
      'SELECT status FROM agent_exploration_nodes WHERE id = $1 AND "taskId" = $2',
      [nodeId, taskId],
    );
    return node.status;
  };
  const taskRow = async (taskId: string) => {
    const [task] = await rows<{
      status: string;
      endReason: string | null;
      goalNodeId: string;
      graphVersion: string;
      version: number;
    }>('SELECT status, "endReason", "goalNodeId", "graphVersion", version FROM agent_exploration_tasks WHERE id = $1', [
      taskId,
    ]);
    return { ...task, graphVersion: Number(task.graphVersion) };
  };

  const newConversation = async (workspaceId: string, userId: string) => {
    const id = randomUUID();
    await dataSource.query(
      'INSERT INTO agent_conversations (id, "workspaceId", "llmConfigId", "createdBy") VALUES ($1, $2, $3, $4)',
      [id, workspaceId, randomUUID(), userId],
    );
    conversationIds.push(id);
    return id;
  };

  const createTargets = async (user: { cookie: string }, workspaceId: string, count: number) => {
    const stamp = Date.now();
    const values = Array.from({ length: count }, (_, i) => 'e2e-explore-' + stamp + '-' + i + '.example.com');
    await request(app.server)
      .post('/api/targets/bulk')
      .set('Cookie', user.cookie)
      .set('X-Workspace-Id', workspaceId)
      .send({ targets: values.map((value) => ({ value, type: 'DOMAIN' })) })
      .expect(201);
    const found = await rows<{ id: string }>('SELECT id FROM assets WHERE "workspaceId" = $1 ORDER BY value', [
      workspaceId,
    ]);
    return found.map((r) => r.id);
  };

  const begin = async (extra: { scopeAssetIds?: string[] } = {}) => {
    const conversationId = await newConversation(workspaceA, userA.userId);
    const started = await service.start({
      workspaceId: workspaceA,
      conversationId,
      createdBy: userA.userId,
      goal: 'find the admin panels',
      ...extra,
    });
    return { ...started, conversationId };
  };

  const noLinks: RunLinks = { parentNodeIds: [], upstreamSubagentIds: [] };
  const result = (over: Partial<SubagentResultInput> = {}): SubagentResultInput => ({
    outcome: 'done',
    summary: 'Mapped the host',
    facts: [],
    candidates: [],
    openQuestions: [],
    ...over,
  });
  const record = (
    taskId: string,
    over: Partial<SubagentResultInput> = {},
    links: RunLinks = noLinks,
    subagentId = randomUUID(),
  ) =>
    service
      .recordRunResult({ workspaceId: workspaceA, taskId, subagentId, result: result(over), links })
      .then((recorded) => ({ subagentId, recorded }));

  /** A run that raised one candidate on the first asset */
  const withCandidate = async (taskId: string, title = 'SQL injection in /login', severity = 'high') => {
    const raised = await record(taskId, {
      specialist: 'webapp-tester',
      candidates: [{ title, severity, class: 'sqli', location: 'POST /login', assetIds: [assetsA[0]] }],
    });
    return { runId: raised.subagentId, candidateId: raised.recorded.candidates[0].id };
  };

  const verdict = (taskId: string, candidateNodeId: string, verifierSubagentId: string, status: VerdictStatus) =>
    service.applyVerdict({
      workspaceId: workspaceA,
      taskId,
      candidateNodeId,
      verifierSubagentId,
      status,
      evidence: 'POST /login user=bob returned 401, user=\' OR 1=1-- returned 500',
    });

  const finding = (
    taskId: string,
    subagentId: string,
    parentIds: string[],
    evidenceVerdict: 'evidence_checked' | 'unverified' | 'output_expired' | null = 'evidence_checked',
    severity = 'high',
  ) =>
    service.addFinding({
      workspaceId: workspaceA,
      taskId,
      subagentId,
      title: 'SQL injection in the login form',
      severity,
      assetIds: [assetsA[0]],
      parentIds,
      evidenceVerdict,
    });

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

    assetsA = await createTargets(userA, workspaceA, 5);
    assetsB = await createTargets(userB, workspaceB, 1);
  });

  afterAll(async () => {
    for (const id of conversationIds) {
      await dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [id]);
    }
    await cleanupE2eData(dataSource, cleanup);
    await closeTestApp(app.app);
  });

  describe('task', () => {
    it('persists the task and its goal, and allows one running task per conversation', async () => {
      const { taskId, goalNodeId, conversationId } = await begin();

      expect(await taskRow(taskId)).toMatchObject({ status: 'running', goalNodeId, graphVersion: 0, version: 1 });
      const nodes = await nodesOf(taskId);
      expect(nodes).toEqual([expect.objectContaining({ id: goalNodeId, kind: 'goal', actor: 'system' })]);

      await expect(
        service.start({ workspaceId: workspaceA, conversationId, createdBy: userA.userId, goal: 'again' }),
      ).rejects.toThrow(ConflictError);
      expect(await count('SELECT count(*) AS n FROM agent_exploration_tasks WHERE "conversationId" = $1', [conversationId])).toBe(1);

      await service.end({ workspaceId: workspaceA, taskId, status: 'stopped', reason: 'e2e' });
      await expect(
        service.start({ workspaceId: workspaceA, conversationId, createdBy: userA.userId, goal: 'again' }),
      ).resolves.toBeDefined();
      expect(await count('SELECT count(*) AS n FROM agent_exploration_tasks WHERE "conversationId" = $1', [conversationId])).toBe(2);
    });

    it('rejects a conversation that belongs to another workspace', async () => {
      const conversationId = await newConversation(workspaceA, userA.userId);
      await expect(
        service.start({ workspaceId: workspaceB, conversationId, createdBy: userB.userId, goal: 'g' }),
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe('recordRunResult', () => {
    it('writes the Result, its facts, candidates and open questions with their edges', async () => {
      const { taskId, goalNodeId } = await begin();
      const { subagentId, recorded } = await record(taskId, {
        specialist: 'recon',
        objective: 'Map the host',
        facts: [{ key: 'host:admin', value: 'admin.example.com answers on 443', assetIds: [assetsA[0]] }],
        candidates: [{ title: 'Exposed admin panel', severity: 'medium', assetIds: [assetsA[0]] }],
        openQuestions: ['Is there a WAF in front?'],
      });

      expect(recorded).toMatchObject({ changed: true, lineageFallback: false, createdNodes: 4, duplicates: 0 });
      const nodes = await nodesOf(taskId);
      const resultNode = nodes.find((n) => n.data.result === true);
      expect(resultNode).toMatchObject({ id: recorded.resultNodeId, kind: 'fact', subagentId });
      expect(resultNode?.data).toMatchObject({ outcome: 'done', specialist: 'recon', objective: 'Map the host' });
      const fact = nodes.find((n) => n.kind === 'fact' && n.data.result !== true);
      const candidate = nodes.find((n) => n.kind === 'candidate');
      const hint = nodes.find((n) => n.kind === 'hint');
      expect(candidate).toMatchObject({ status: 'open', subagentId });
      expect(hint).toMatchObject({ actor: 'worker', title: 'Is there a WAF in front?' });

      expect(await edgesOf(taskId)).toEqual(
        expect.arrayContaining([
          { fromId: goalNodeId, toId: recorded.resultNodeId, kind: 'derived_from' },
          { fromId: recorded.resultNodeId, toId: fact?.id, kind: 'yields' },
          { fromId: recorded.resultNodeId, toId: candidate?.id, kind: 'yields' },
          { fromId: recorded.resultNodeId, toId: hint?.id, kind: 'yields' },
        ]),
      );
      expect((await taskRow(taskId)).graphVersion).toBe(1);
      expect(
        await count('SELECT count(*) AS n FROM agent_exploration_anchors WHERE "taskId" = $1 AND "assetId" = $2', [
          taskId,
          assetsA[0],
        ]),
      ).toBe(2);
    });

    it('records a run once: a repeat changes nothing', async () => {
      const { taskId } = await begin();
      const first = await record(taskId, { facts: [{ key: 'k', value: 'one' }] });
      const again = await record(taskId, { facts: [{ key: 'k2', value: 'two' }] }, noLinks, first.subagentId);

      expect(first.recorded.changed).toBe(true);
      expect(again.recorded).toMatchObject({ changed: false, resultNodeId: null, createdNodes: 0 });
      const results = (await nodesOf(taskId)).filter((n) => n.data.result === true && n.subagentId === first.subagentId);
      expect(results).toHaveLength(1);
      expect((await nodesOf(taskId)).filter((n) => n.data.key === 'k2')).toHaveLength(0);
      expect((await taskRow(taskId)).graphVersion).toBe(1);
    });

    // Both calls race for the same run: the service must let one of them write
    // and answer the other as already recorded (changed: false)
    it('lets exactly one of two concurrent identical calls win', async () => {
      const { taskId } = await begin();
      const subagentId = randomUUID();
      const same = { facts: [{ key: 'host:x', value: 'x is up' }], candidates: [{ title: 'Open redirect', assetIds: [assetsA[1]] }] };

      const calls = await Promise.all([
        record(taskId, same, noLinks, subagentId),
        record(taskId, same, noLinks, subagentId),
      ]);

      expect(calls.filter((c) => c.recorded.changed)).toHaveLength(1);
      const nodes = await nodesOf(taskId);
      expect(nodes.filter((n) => n.data.result === true && n.subagentId === subagentId)).toHaveLength(1);
      expect(nodes.filter((n) => n.kind === 'candidate')).toHaveLength(1);
      expect((await taskRow(taskId)).graphVersion).toBe(1);
    });

    it('keeps every Result when several runs finish at the same time', async () => {
      const { taskId } = await begin();
      const runs = await Promise.all(
        ['recon', 'webapp-tester', 'network-tester', 'researcher'].map((specialist, i) =>
          record(taskId, { specialist, facts: [{ key: 'fact:' + i, value: 'fact ' + i }] }),
        ),
      );

      expect(runs.every((r) => r.recorded.changed)).toBe(true);
      const nodes = await nodesOf(taskId);
      expect(nodes.filter((n) => n.data.result === true)).toHaveLength(4);
      expect(nodes.filter((n) => n.kind === 'fact' && n.data.result !== true)).toHaveLength(4);
      expect((await taskRow(taskId)).graphVersion).toBe(4);
    });
  });

  describe('lineage', () => {
    it('falls back to the goal for a missing parent, and keeps a valid parent and an upstream run', async () => {
      const { taskId, goalNodeId } = await begin();

      const orphan = await record(taskId, { facts: [{ key: 'login', value: 'login form at /admin' }] }, {
        parentNodeIds: [randomUUID()],
        upstreamSubagentIds: [],
      });
      expect(orphan.recorded.lineageFallback).toBe(true);
      const orphanEdges = await edgesOf(taskId);
      expect(orphanEdges).toHaveLength(2);
      expect(orphanEdges).toEqual(
        expect.arrayContaining([
          { fromId: goalNodeId, toId: orphan.recorded.resultNodeId, kind: 'derived_from' },
          expect.objectContaining({ fromId: orphan.recorded.resultNodeId, kind: 'yields' }),
        ]),
      );

      const fact = (await nodesOf(taskId)).find((n) => n.kind === 'fact' && n.data.result !== true);
      const child = await record(taskId, { facts: [{ key: 'creds', value: 'default credentials rejected' }] }, {
        parentNodeIds: [fact?.id as string],
        upstreamSubagentIds: [orphan.subagentId],
      });

      expect(child.recorded.lineageFallback).toBe(false);
      expect(await edgesOf(taskId)).toEqual(
        expect.arrayContaining([
          { fromId: fact?.id, toId: child.recorded.resultNodeId, kind: 'derived_from' },
          { fromId: orphan.recorded.resultNodeId, toId: child.recorded.resultNodeId, kind: 'derived_from' },
        ]),
      );
      expect(await repo.load(taskId)).toMatchObject({ graphVersion: 2 });
    });

    it('does not take an operator hint as a parent', async () => {
      const { taskId, goalNodeId } = await begin();
      const hint = await service.addHint({ workspaceId: workspaceA, taskId, title: 'look at /admin' });

      const run = await record(taskId, {}, { parentNodeIds: [hint.id], upstreamSubagentIds: [] });

      expect(run.recorded.lineageFallback).toBe(true);
      expect(await edgesOf(taskId)).toContainEqual({ fromId: goalNodeId, toId: run.recorded.resultNodeId, kind: 'derived_from' });
    });
  });

  describe('de-duplication', () => {
    it('keeps one fact and one candidate for what two runs report, and links the later run', async () => {
      const { taskId } = await begin();
      const web = await record(taskId, {
        specialist: 'webapp-tester',
        facts: [{ key: 'tech:nginx', value: 'nginx 1.2', assetIds: [assetsA[0]] }],
        candidates: [
          { title: 'SQL injection in /login', class: 'sqli', location: 'POST /login user', assetIds: [assetsA[0]] },
        ],
      });
      const net = await record(taskId, {
        specialist: 'network-tester',
        facts: [{ key: 'TECH:nginx', value: 'Nginx 1.2 (banner)', assetIds: [assetsA[0]] }],
        candidates: [
          { title: 'SQLi at the login form', class: 'SQLI', location: 'post  /login user', assetIds: [assetsA[0]] },
        ],
      });

      expect(net.recorded).toMatchObject({ changed: true, createdNodes: 1, duplicates: 2 });
      expect(net.recorded.candidates).toEqual([
        { id: web.recorded.candidates[0].id, title: 'SQL injection in /login', duplicate: true },
      ]);
      const nodes = await nodesOf(taskId);
      expect(nodes.filter((n) => n.kind === 'candidate')).toHaveLength(1);
      expect(nodes.filter((n) => n.kind === 'fact' && n.data.result !== true)).toHaveLength(1);
      expect(await edgesOf(taskId)).toContainEqual({
        fromId: net.recorded.resultNodeId,
        toId: web.recorded.candidates[0].id,
        kind: 'derived_from',
      });
    });

    it('keeps two candidates that differ in location or asset', async () => {
      const { taskId } = await begin();
      await record(taskId, {
        candidates: [
          { title: 'Reflected XSS', class: 'xss', location: '/search?q', assetIds: [assetsA[0]] },
          { title: 'Reflected XSS', class: 'xss', location: '/profile?name', assetIds: [assetsA[0]] },
          { title: 'Reflected XSS', class: 'xss', location: '/search?q', assetIds: [assetsA[1]] },
        ],
      });
      expect((await nodesOf(taskId)).filter((n) => n.kind === 'candidate')).toHaveLength(3);
    });
  });

  describe('applyVerdict', () => {
    it('confirms a candidate from a run other than its own, with a verifies edge from that run', async () => {
      const { taskId } = await begin();
      const { runId, candidateId } = await withCandidate(taskId);
      const verifier = await record(taskId, { specialist: 'exploit-verifier' });

      const applied = await verdict(taskId, candidateId, verifier.subagentId, 'confirmed');

      expect(applied).toMatchObject({ changed: true, candidateStatus: 'confirmed', verdictNodeId: expect.any(String) });
      expect(await statusOf(taskId, candidateId)).toBe('confirmed');
      // The evidence stays in a Confirmed fact of the verifier, next to the verifies edge
      expect((await nodesOf(taskId)).find((n) => n.id === applied.verdictNodeId)).toMatchObject({
        kind: 'fact',
        subagentId: verifier.subagentId,
        data: expect.objectContaining({ verdict: 'confirmed', candidateId }),
      });
      expect(await edgesOf(taskId)).toContainEqual({
        fromId: verifier.recorded.resultNodeId,
        toId: candidateId,
        kind: 'verifies',
      });
      await expect(verdict(taskId, candidateId, verifier.subagentId, 'confirmed')).resolves.toMatchObject({ changed: false });
      await expect(verdict(taskId, candidateId, runId, 'confirmed')).rejects.toThrow(ConflictError);
    });

    it('refuses a verdict from the run that raised the candidate', async () => {
      const { taskId } = await begin();
      const { runId, candidateId } = await withCandidate(taskId);

      await expect(verdict(taskId, candidateId, runId, 'confirmed')).rejects.toThrow(ConflictError);
      expect(await statusOf(taskId, candidateId)).toBe('open');
      expect((await taskRow(taskId)).graphVersion).toBe(1);
    });

    it('writes a "Ruled out" fact with a verifies edge, and ruled_out is final', async () => {
      const { taskId } = await begin();
      const { candidateId } = await withCandidate(taskId, 'Open redirect on /logout');
      const verifier = await record(taskId, { specialist: 'exploit-verifier' });

      const applied = await verdict(taskId, candidateId, verifier.subagentId, 'ruled_out');

      expect(applied).toMatchObject({ changed: true, candidateStatus: 'ruled_out' });
      const nodes = await nodesOf(taskId);
      const ruledOut = nodes.find((n) => n.title === 'Ruled out: Open redirect on /logout');
      expect(ruledOut).toMatchObject({ id: applied.verdictNodeId, kind: 'fact', subagentId: verifier.subagentId });
      expect(ruledOut?.data).toMatchObject({ ruledOut: true, verdict: 'ruled_out', candidateId });
      expect(await edgesOf(taskId)).toEqual(
        expect.arrayContaining([
          { fromId: candidateId, toId: ruledOut?.id, kind: 'derived_from' },
          { fromId: verifier.recorded.resultNodeId, toId: candidateId, kind: 'verifies' },
        ]),
      );

      const other = await record(taskId, { specialist: 'retester' });
      await expect(verdict(taskId, candidateId, other.subagentId, 'confirmed')).rejects.toThrow(ConflictError);
    });

    it('lets the verdict fact carry the verifies edge when the verifier has no Result yet', async () => {
      const { taskId } = await begin();
      const { candidateId } = await withCandidate(taskId, 'Weak TLS ciphers');

      const applied = await verdict(taskId, candidateId, randomUUID(), 'ruled_out');

      expect(applied.verdictNodeId).not.toBeNull();
      expect(await edgesOf(taskId)).toContainEqual({ fromId: applied.verdictNodeId, toId: candidateId, kind: 'verifies' });
    });

    it('keeps the candidate open on an inconclusive verdict, and lets a retest re-judge a confirmed one', async () => {
      const { taskId } = await begin();
      const { candidateId } = await withCandidate(taskId);
      const first = await record(taskId, { specialist: 'exploit-verifier' });
      const second = await record(taskId, { specialist: 'retester' });

      const inconclusive = await verdict(taskId, candidateId, first.subagentId, 'inconclusive');
      expect(inconclusive).toMatchObject({ changed: true, candidateStatus: 'open' });
      expect((await nodesOf(taskId)).some((n) => n.title.startsWith('Inconclusive: '))).toBe(true);

      await verdict(taskId, candidateId, first.subagentId, 'confirmed');
      expect(await statusOf(taskId, candidateId)).toBe('confirmed');
      await verdict(taskId, candidateId, second.subagentId, 'ruled_out');
      expect(await statusOf(taskId, candidateId)).toBe('ruled_out');
    });

    it('does not find a candidate of another task, or a malformed id', async () => {
      const { taskId } = await begin();
      const other = await begin();
      const foreign = await withCandidate(other.taskId);

      await expect(verdict(taskId, foreign.candidateId, randomUUID(), 'confirmed')).rejects.toThrow(NotFoundError);
      await expect(verdict(taskId, 'not-a-uuid', randomUUID(), 'confirmed')).rejects.toThrow(NotFoundError);
    });
  });

  describe('addFinding and proveGoal', () => {
    it('confirms a candidate only for a different run and a checked evidence verdict', async () => {
      const { taskId } = await begin();
      const { runId, candidateId } = await withCandidate(taskId);
      const prover = randomUUID();

      const unverified = await finding(taskId, prover, [candidateId], 'unverified');
      expect(unverified).toMatchObject({ changed: true, confirmedCandidateIds: [] });
      expect(await statusOf(taskId, candidateId)).toBe('open');
      const unchecked = await finding(taskId, prover, [candidateId], null);
      expect(unchecked.confirmedCandidateIds).toEqual([]);
      expect(await statusOf(taskId, candidateId)).toBe('open');

      const own = await finding(taskId, runId, [candidateId], 'evidence_checked');
      expect(own.confirmedCandidateIds).toEqual([]);
      expect(await statusOf(taskId, candidateId)).toBe('open');

      const checked = await finding(taskId, prover, [candidateId], 'evidence_checked');
      expect(checked.confirmedCandidateIds).toEqual([candidateId]);
      expect(await statusOf(taskId, candidateId)).toBe('confirmed');
      const stored = (await nodesOf(taskId)).find((n) => n.id === checked.node?.id);
      expect(stored).toMatchObject({ kind: 'finding', subagentId: prover });
      expect(stored?.data).toMatchObject({ evidenceVerdict: 'evidence_checked', severity: 'high' });
      expect(await edgesOf(taskId)).toContainEqual({ fromId: candidateId, toId: checked.node?.id, kind: 'proves' });
    });

    it('refuses a goal proof for unchecked evidence, for another task\'s node and for a non-finding', async () => {
      const { taskId } = await begin();
      const { candidateId } = await withCandidate(taskId);
      const unchecked = await finding(taskId, randomUUID(), [candidateId], 'unverified', 'medium');

      await expect(
        service.proveGoal({ workspaceId: workspaceA, taskId, findingIds: [unchecked.node?.id as string] }),
      ).resolves.toMatchObject({ proven: false, reason: expect.stringContaining('no verified evidence') });
      await expect(
        service.proveGoal({ workspaceId: workspaceA, taskId, findingIds: [candidateId] }),
      ).resolves.toMatchObject({ proven: false, reason: expect.stringContaining('is not a finding') });
      await expect(
        service.proveGoal({ workspaceId: workspaceA, taskId, findingIds: [randomUUID()] }),
      ).resolves.toMatchObject({ proven: false, reason: expect.stringContaining('not part of this exploration') });
      expect((await taskRow(taskId)).status).toBe('running');
    });

    it('needs a confirmed candidate parent for a high or critical finding (Q16)', async () => {
      const { taskId } = await begin();
      const lone = await finding(taskId, randomUUID(), [], 'evidence_checked', 'high');

      const refused = await service.proveGoal({ workspaceId: workspaceA, taskId, findingIds: [lone.node?.id as string] });
      expect(refused).toMatchObject({ proven: false, reason: expect.stringContaining('independent verification') });
      expect((await taskRow(taskId)).status).toBe('running');

      const { candidateId } = await withCandidate(taskId, 'IDOR on /api/orders/{id}', 'critical');
      const confirmed = await finding(taskId, randomUUID(), [candidateId], 'evidence_checked', 'critical');
      expect(confirmed.confirmedCandidateIds).toEqual([candidateId]);

      await expect(
        service.proveGoal({
          workspaceId: workspaceA,
          taskId,
          findingIds: [confirmed.node?.id as string],
          summary: 'Order IDOR confirmed',
        }),
      ).resolves.toEqual({ proven: true });
      expect(await taskRow(taskId)).toMatchObject({ status: 'proven', endReason: 'Order IDOR confirmed' });
      await expect(
        service.proveGoal({ workspaceId: workspaceA, taskId, findingIds: [confirmed.node?.id as string] }),
      ).rejects.toThrow(ConflictError);
    });

    it('proves a goal from a checked finding below high without a verifier', async () => {
      const { taskId } = await begin();
      const medium = await finding(taskId, randomUUID(), [], 'evidence_checked', 'medium');

      await expect(
        service.proveGoal({ workspaceId: workspaceA, taskId, findingIds: [medium.node?.id as string] }),
      ).resolves.toEqual({ proven: true });
      expect((await taskRow(taskId)).status).toBe('proven');
    });
  });

  describe('an ended task', () => {
    it('takes only hints', async () => {
      const { taskId, goalNodeId } = await begin();
      const { candidateId } = await withCandidate(taskId);
      await service.end({ workspaceId: workspaceA, taskId, status: 'exhausted', reason: 'nothing left' });
      const version = (await taskRow(taskId)).graphVersion;

      expect((await record(taskId, { facts: [{ key: 'late', value: 'late fact' }] })).recorded.changed).toBe(false);
      expect(await finding(taskId, randomUUID(), [candidateId])).toMatchObject({ changed: false, node: null });
      await expect(verdict(taskId, candidateId, randomUUID(), 'confirmed')).resolves.toMatchObject({ changed: false });
      await expect(
        service.anchor({ workspaceId: workspaceA, taskId, nodeId: goalNodeId, assetIds: [assetsA[0]] }),
      ).rejects.toThrow(ConflictError);
      await expect(service.prepareAssignment({ workspaceId: workspaceA, taskId })).rejects.toThrow(ConflictError);
      await expect(
        service.end({ workspaceId: workspaceA, taskId, status: 'stopped', reason: 'again' }),
      ).rejects.toThrow(ConflictError);

      const hint = await service.addHint({ workspaceId: workspaceA, taskId, title: 'note for the report' });
      expect((await nodesOf(taskId)).some((n) => n.id === hint.id && n.kind === 'hint' && n.actor === 'operator')).toBe(true);
      expect(await taskRow(taskId)).toMatchObject({ status: 'exhausted', graphVersion: version });
    });
  });

  describe('concurrency', () => {
    it('loses an optimistic save when the task changed since it was loaded', async () => {
      const { taskId } = await begin();
      const first = await repo.load(taskId);
      const second = await repo.load(taskId);
      if (!first || !second) throw new Error('task not found');
      first.addHint({ title: 'one' });
      second.addHint({ title: 'two' });

      await repo.save(first);
      await expect(repo.save(second)).rejects.toThrow(ConflictError);

      const final = await repo.load(taskId);
      expect(final?.nodes.filter((n) => n.kind === 'hint').map((n) => n.title)).toEqual(['one']);
    });
  });

  describe('workspaces and scope', () => {
    it('keeps another workspace out', async () => {
      const { taskId } = await begin();

      const run = await record(taskId, {
        facts: [{ key: 'mine', value: 'mine', assetIds: [assetsA[0]] }, { key: 'theirs', value: 'theirs', assetIds: [assetsB[0]] }],
      });
      expect(run.recorded.rejectedAssetIds).toEqual([assetsB[0]]);
      expect(
        await count('SELECT count(*) AS n FROM agent_exploration_anchors WHERE "assetId" = $1', [assetsB[0]]),
      ).toBe(0);

      await expect(service.overview(workspaceB, taskId)).rejects.toThrow(NotFoundError);
      await expect(service.getTask(workspaceB, taskId)).rejects.toThrow(NotFoundError);
      await expect(service.addHint({ workspaceId: workspaceB, taskId, title: 'sneaky' })).rejects.toThrow(NotFoundError);
      await expect(
        service.recordRunResult({ workspaceId: workspaceB, taskId, subagentId: randomUUID(), result: result(), links: noLinks }),
      ).rejects.toThrow(NotFoundError);
      await expect(service.prepareAssignment({ workspaceId: workspaceB, taskId })).rejects.toThrow(NotFoundError);
      await expect(service.taskOfConversation(workspaceB, (await repo.load(taskId))?.conversationId as string)).resolves.toBeNull();

      const prepared = await service.prepareAssignment({
        workspaceId: workspaceA,
        taskId,
        assetIds: [assetsB[0], assetsA[2]],
      });
      expect(prepared).toMatchObject({ assetIds: [assetsA[2]], rejectedAssetIds: [assetsB[0]], lineageFallback: false });
    });

    it('keeps anchors inside the scope frozen at start', async () => {
      const { taskId, scopeSize } = await begin({ scopeAssetIds: [assetsA[1], assetsB[0]] });
      expect(scopeSize).toBe(1);

      const run = await record(taskId, {
        facts: [
          { key: 'in', value: 'inside the scope', assetIds: [assetsA[1]] },
          { key: 'out', value: 'outside the scope', assetIds: [assetsA[2]] },
        ],
      });

      expect(run.recorded.rejectedAssetIds).toEqual([assetsA[2]]);
      expect((await service.getTask(workspaceA, taskId)).scopeAssetIds).toEqual([assetsA[1]]);
      expect((await service.overview(workspaceA, taskId)).coverage).toEqual({ anchoredAssets: 1, totalAssets: 1, ratio: 1 });
    });
  });

  describe('coverage', () => {
    it('counts what each run anchored per asset and kind, and the distinct assets against the workspace', async () => {
      const { taskId } = await begin();
      const web = await record(taskId, {
        facts: [
          { key: 'a0', value: 'fact on a0', assetIds: [assetsA[0]] },
          { key: 'a1', value: 'fact on a1', assetIds: [assetsA[1]] },
        ],
        candidates: [{ title: 'Missing HSTS', assetIds: [assetsA[1]] }],
      });
      const net = await record(taskId, { facts: [{ key: 'a1-net', value: 'port 22 open', assetIds: [assetsA[1]] }] });

      const cells = await service.coverageCells(taskId);
      expect(cells).toHaveLength(4);
      expect(cells).toEqual(
        expect.arrayContaining([
          { assetId: assetsA[0], subagentId: web.subagentId, kind: 'fact', nodes: 1 },
          { assetId: assetsA[1], subagentId: web.subagentId, kind: 'fact', nodes: 1 },
          { assetId: assetsA[1], subagentId: web.subagentId, kind: 'candidate', nodes: 1 },
          { assetId: assetsA[1], subagentId: net.subagentId, kind: 'fact', nodes: 1 },
        ]),
      );
      expect(await service.coverageCells(taskId, { assetIds: [assetsA[0], 'not-a-uuid'] })).toEqual([
        { assetId: assetsA[0], subagentId: web.subagentId, kind: 'fact', nodes: 1 },
      ]);
      expect(await service.coverageCells('not-a-uuid')).toEqual([]);

      const overview = await service.overview(workspaceA, taskId);
      const enabled = await count('SELECT count(*) AS n FROM assets WHERE "workspaceId" = $1 AND "isEnabled" = true', [workspaceA]);
      expect(overview.coverage).toEqual({
        anchoredAssets: 2,
        totalAssets: enabled,
        ratio: Math.round((2 / enabled) * 10_000) / 10_000,
      });
      expect(overview.counts).toMatchObject({ runs: 2, facts: 3, candidates: { open: 1, confirmed: 0, ruledOut: 0 } });
      expect(overview.openCandidates).toHaveLength(1);
    });
  });

  describe('cascades', () => {
    it('removes an anchor with its asset and keeps the node', async () => {
      const { taskId } = await begin({ scopeAssetIds: [assetsA[3], assetsA[4]] });
      const run = await record(taskId, {
        facts: [{ key: 'both', value: 'on two assets' }],
        candidates: [{ title: 'Debug page', assetIds: [assetsA[3], assetsA[4]] }],
      });
      const candidateId = run.recorded.candidates[0].id;
      expect((await service.overview(workspaceA, taskId)).coverage).toEqual({ anchoredAssets: 2, totalAssets: 2, ratio: 1 });

      // Permanently deletes assetsA[4]: later tests of this file must not use it
      await dataSource.query('DELETE FROM assets WHERE id = $1', [assetsA[4]]);

      const anchors = await rows<{ assetId: string }>('SELECT "assetId" FROM agent_exploration_anchors WHERE "nodeId" = $1', [
        candidateId,
      ]);
      expect(anchors.map((a) => a.assetId)).toEqual([assetsA[3]]);
      expect((await nodesOf(taskId)).some((n) => n.id === candidateId)).toBe(true);
      expect((await service.overview(workspaceA, taskId)).coverage).toEqual({ anchoredAssets: 1, totalAssets: 1, ratio: 1 });
    });

    it('removes the whole graph with its conversation', async () => {
      const { taskId, conversationId } = await begin();
      const run = await record(taskId, { candidates: [{ title: 'Debug page', assetIds: [assetsA[2]] }] });
      await finding(taskId, randomUUID(), run.recorded.candidates.map((c) => c.id));

      await dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [conversationId]);

      for (const [table, column] of [
        ['agent_exploration_tasks', 'id'],
        ['agent_exploration_nodes', 'taskId'],
        ['agent_exploration_edges', 'taskId'],
        ['agent_exploration_anchors', 'taskId'],
      ]) {
        expect(await count('SELECT count(*) AS n FROM ' + table + ' WHERE "' + column + '" = $1', [taskId])).toBe(0);
      }
    });
  });
});
