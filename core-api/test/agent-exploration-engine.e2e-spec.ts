// First: AppModule loads the module graph in the order main.ts does.
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { AgentsConfigService } from '@/modules/agents/agents.config';
import { ExplorationPlannerProcessor } from '@/modules/agents/exploration/exploration-planner.processor';
import { LlmConfigResolver } from '@/modules/agents/llm-config.resolver';
import { toolOutputKey } from '@/modules/agents/tools/tool-output-store';
import { RedisService } from '@/services/redis/redis.service';
import { streamText } from 'ai';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

jest.mock('ai', () => ({
  ...jest.requireActual<Record<string, unknown>>('ai'),
  streamText: jest.fn(),
}));

type ToolMap = Record<string, { execute: (input: unknown, options: unknown) => Promise<unknown> }>;
type Json = Record<string, any>;
interface IntentRow {
  id: string;
  title: string;
  status: string;
  attempts: number;
  claimedBy: string | null;
  subagentId: string | null;
}
interface WorkerRow {
  intentId: string;
  name: string;
  status: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The exploration engine end to end on real Postgres and Redis, with the LLM
 * replaced by scripts that call the real tools (permissions, approval gate and
 * graph writes all run).
 *
 * Proofs:
 *  1. A planner round dispatches two intents; each is claimed exactly once and
 *     served by its own worker run.
 *  2. The workers write facts, and a proposed vulnerability becomes a finding
 *     node with a `proves` edge, carrying the server's evidence verdict.
 *  3. `prove_goal` ends the task `proven`; afterwards nothing wakes a model.
 *  4. A round whose graph version was already planned makes no LLM call.
 */
describe('Exploration engine', () => {
  jest.setTimeout(120_000);

  let app: TestApp;
  let exploration: ExplorationService;
  let workspaceId: string;
  let headers: Record<string, string>;
  let userId: string;
  let assetId: string;
  const cleanup = { workspaceIds: [] as string[], userIds: [] as string[] };
  const conversationIds: string[] = [];

  const streamTextMock = streamText as unknown as jest.Mock;
  const plannerCalls: string[] = [];
  const workerCalls: string[] = [];

  const newConversation = async (goal: string) => {
    const id = randomUUID();
    await app.dataSource.query(
      `INSERT INTO agent_conversations (id, "workspaceId", "llmConfigId", "createdBy", metadata)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, workspaceId, randomUUID(), userId, JSON.stringify({ goal })],
    );
    conversationIds.push(id);
    return id;
  };

  const run = (tools: ToolMap, name: string, input: unknown) =>
    tools[name].execute(input, { toolCallId: randomUUID(), messages: [] }) as Promise<Json>;

  /** The planner: dispatch two directions once, prove the goal once a checked finding stands and no worker is left. */
  async function plannerRound(tools: ToolMap): Promise<void> {
    const overview = await run(tools, 'get_exploration_overview', {});
    const intents = overview.counts.intents as Record<string, number>;
    const total = Object.values(intents).reduce((a, b) => a + b, 0);
    if (total === 0) {
      for (const title of ['Probe the login form', 'Fingerprint the web server']) {
        await run(tools, 'dispatch_intent', {
          title,
          objective: `${title} of the demo target and report what you establish.`,
          assetIds: [assetId],
        });
      }
      return;
    }
    const finding = (overview.nodes as Json[]).find((n) => n.kind === 'finding');
    if (finding && intents.open + intents.claimed === 0) {
      await run(tools, 'prove_goal', { findingIds: [finding.id], summary: 'SQL injection on the login form' });
    }
  }

  /** A worker: record a fact; the login worker also proposes a vulnerability citing a stored output. */
  async function workerRound(tools: ToolMap, conversationId: string): Promise<void> {
    const info = await run(tools, 'get_intent_assets', {});
    const title = String(info.intent.title);
    workerCalls.push(title);
    await run(tools, 'record_fact', { title: `Observed while: ${title}`, assetIds: [assetId] });
    if (!title.includes('login')) return;
    const runId = randomUUID();
    const quote = "You have an error in your SQL syntax near ''";
    await app.app
      .get(RedisService)
      .cacheClient.set(toolOutputKey(conversationId, runId), `HTTP/1.1 500\n${quote}\n`, 'EX', 3600);
    const proposed = await run(tools, 'propose_vulnerability', {
      assetId,
      name: 'SQL injection in the login form',
      severity: 'high',
      evidence: {
        requests: ["POST /login user=' OR 1=1--"],
        responses: [quote],
        baseline: 'POST /login user=bob returned 401 without an SQL error',
        citations: [{ runId, quote }],
      },
    });
    if (!proposed.exploration?.findingId) throw new Error(`no finding recorded: ${JSON.stringify(proposed)}`);
  }

  beforeAll(async () => {
    app = await createTestApp();
    exploration = app.app.get(ExplorationService, { strict: false });

    const fixture = await createUserWithWorkspace(app.server, 'engine');
    workspaceId = fixture.workspace.id;
    userId = fixture.user.userId;
    headers = fixture.headers;
    cleanup.workspaceIds.push(workspaceId);
    cleanup.userIds.push(userId);

    await app.dataSource.query(
      `UPDATE workspaces
          SET settings = coalesce(settings, '{}'::jsonb)
                         || jsonb_build_object('agents', jsonb_build_object('explorationEngine', true))
        WHERE id = $1`,
      [workspaceId],
    );
    await request(app.server)
      .post('/api/targets/bulk')
      .set(headers)
      .send({ targets: [{ value: `e2e-engine-${Date.now()}.example.com`, type: 'DOMAIN' }] })
      .expect(201);
    const [asset] = await app.dataSource.query('SELECT id FROM assets WHERE "workspaceId" = $1', [workspaceId]);
    assetId = asset.id;

    // The model: no provider is configured in the test database
    const fakeConfig = { id: randomUUID(), provider: 'openai', model: 'gpt-test', maxSteps: 20 };
    jest.spyOn(LlmConfigResolver.prototype, 'resolveLLMConfigWithOverrides').mockResolvedValue(fakeConfig as never);
    jest.spyOn(LlmConfigResolver.prototype, 'createLanguageModel').mockResolvedValue({} as never);
    jest.spyOn(AgentsConfigService.prototype, 'resolveSubagentLLMConfig').mockResolvedValue(fakeConfig as never);
    jest.spyOn(AgentsConfigService.prototype, 'createLanguageModel').mockResolvedValue({} as never);

    streamTextMock.mockImplementation((options: { tools: ToolMap; messages: Array<{ content: string }> }) => {
      const finished = (async () => {
        if ('dispatch_intent' in options.tools) {
          plannerCalls.push('round');
          await plannerRound(options.tools);
        } else if ('record_fact' in options.tools) {
          const conversationId = conversationIds[0];
          await workerRound(options.tools, conversationId);
        }
      })();
      const steps = finished.then(() => [{ usage: { inputTokens: 100, outputTokens: 20 }, toolCalls: [], content: [], text: '' }]);
      return { steps, text: finished.then(() => 'done') };
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const id of conversationIds) {
      await app.dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [id]);
    }
    await cleanupE2eData(app.dataSource, cleanup);
    await closeTestApp(app.app);
  });

  const taskStatus = async (taskId: string): Promise<string> => {
    const [row] = await app.dataSource.query('SELECT status FROM agent_exploration_tasks WHERE id = $1', [taskId]);
    return row.status as string;
  };

  const waitFor = async (taskId: string, status: string, ms = 90_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const current = await taskStatus(taskId);
      if (current === status) return;
      if (Date.now() > deadline) throw new Error(`task stayed ${current}, wanted ${status}`);
      await sleep(500);
    }
  };

  it('plans two intents, runs one worker per intent, records a finding and proves the goal', async () => {
    const conversationId = await newConversation('Find the admin panel of the demo target');
    const res = await request(app.server)
      .post(`/api/agents/conversations/${conversationId}/exploration`)
      .set(headers)
      .send({})
      .expect(201);
    const taskId = (res.body as { taskId: string }).taskId;

    await waitFor(taskId, 'proven');

    // 1. Two intents, each claimed once, each served by its own worker run
    const intentRows: unknown = await app.dataSource.query(
      `SELECT id, title, status, attempts, "claimedBy", "subagentId" FROM agent_exploration_nodes
        WHERE "taskId" = $1 AND kind = 'intent' ORDER BY "createdAt"`,
      [taskId],
    );
    const intents = intentRows as IntentRow[];
    expect(intents).toHaveLength(2);
    expect(intents.map((i) => i.attempts)).toEqual([1, 1]);
    expect(intents.every((i) => i.claimedBy)).toBe(true);
    // Both ended before the task was proven
    expect(intents.map((i) => i.status).sort()).toEqual(['done', 'done']);
    const workerRows: unknown = await app.dataSource.query(
      `SELECT metadata->>'intentId' AS "intentId", name, status FROM agent_subagents WHERE "conversationId" = $1`,
      [conversationId],
    );
    const workers = workerRows as WorkerRow[];
    expect(workers).toHaveLength(2);
    expect(new Set(workers.map((w) => w.intentId))).toEqual(new Set(intents.map((i) => i.id)));
    expect(workers.every((w) => w.name === 'exploration-worker' && w.status === 'completed')).toBe(true);
    expect(workerCalls.sort()).toEqual(['Fingerprint the web server', 'Probe the login form']);

    // 2. Facts and the finding with its checked evidence, linked back to the goal
    const nodes: Json[] = await app.dataSource.query(
      'SELECT id, kind, title, data, "vulnerabilityId" FROM agent_exploration_nodes WHERE "taskId" = $1',
      [taskId],
    );
    expect(nodes.filter((n) => n.kind === 'fact').length).toBeGreaterThanOrEqual(2);
    const finding = nodes.find((n) => n.kind === 'finding');
    expect(finding?.vulnerabilityId).toBeTruthy();
    expect(finding?.data.evidenceVerdict).toBe('evidence_checked');
    const [vulnerability] = await app.dataSource.query('SELECT "reviewStatus" FROM vulnerabilities WHERE id = $1', [
      finding?.vulnerabilityId,
    ]);
    expect(vulnerability.reviewStatus).toBe('pending_review');
    const proves: Json[] = await app.dataSource.query(
      `SELECT "fromId" FROM agent_exploration_edges WHERE "taskId" = $1 AND "toId" = $2 AND kind = 'proves'`,
      [taskId, finding?.id],
    );
    expect(proves).toHaveLength(1);
    expect(intents.map((i) => i.id)).toContain(proves[0].fromId);
    const [anchored] = await app.dataSource.query(
      'SELECT count(*)::int AS n FROM agent_exploration_anchors WHERE "taskId" = $1 AND "assetId" = $2',
      [taskId, assetId],
    );
    expect(anchored.n).toBeGreaterThanOrEqual(3);

    // 3. Proven, with the usage of the planner and the workers, and nothing wakes a model afterwards
    const [task] = await app.dataSource.query(
      'SELECT status, "endReason", usage FROM agent_exploration_tasks WHERE id = $1',
      [taskId],
    );
    expect(task).toMatchObject({ status: 'proven', endReason: 'SQL injection on the login form' });
    expect(task.usage.tokens).toBeGreaterThanOrEqual(120 * 3);
    expect(task.usage.plannerRounds).toBeGreaterThanOrEqual(2);
    const calls = plannerCalls.length;
    await sleep(5_000);
    expect(plannerCalls).toHaveLength(calls);

    // The snapshot route shows it to its owner and to nobody else
    const snapshot = await request(app.server)
      .get(`/api/agents/conversations/${conversationId}/exploration`)
      .set(headers)
      .expect(200);
    expect((snapshot.body as Json).task).toMatchObject({ id: taskId, status: 'proven', counts: { findings: 1 } });
    const graph = await request(app.server)
      .get(`/api/agents/conversations/${conversationId}/exploration/graph?limit=3`)
      .set(headers)
      .expect(200);
    expect((graph.body as Json).nodes).toHaveLength(3);
    expect((graph.body as Json).hasNextPage).toBe(true);
    const other = await createUserWithWorkspace(app.server, 'engine-other');
    cleanup.workspaceIds.push(other.workspace.id);
    cleanup.userIds.push(other.user.userId);
    await request(app.server)
      .get(`/api/agents/conversations/${conversationId}/exploration`)
      .set(other.headers)
      .expect(404);
  });

  it('makes no LLM call for a round whose graph version was already planned', async () => {
    const conversationId = await newConversation('Check the idle path');
    const { taskId } = await exploration.start({
      workspaceId,
      conversationId,
      createdBy: userId,
      goal: 'Check the idle path',
    });
    // One round already ran and saw this version
    await exploration.recordUsage(workspaceId, taskId, { plannerRounds: 1 });
    const processor = app.app.get(ExplorationPlannerProcessor, { strict: false });
    const before = streamTextMock.mock.calls.length;

    const outcome = await processor.process({ data: { taskId, workspaceId } } as never);

    expect(outcome).toBe('idle');
    expect(streamTextMock.mock.calls.length).toBe(before);
    await exploration.end({ workspaceId, taskId, status: 'stopped', reason: 'test over' });
    await expect(processor.process({ data: { taskId, workspaceId } } as never)).resolves.toBe('ended');
    expect(streamTextMock.mock.calls.length).toBe(before);
  });
});
