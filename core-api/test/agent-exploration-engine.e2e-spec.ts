// First: AppModule loads the module graph in the order main.ts does.
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { AgentsConfigService } from '@/modules/agents/agents.config';
import { AgentsSubagentsService } from '@/modules/agents/agents.subagents';
import { AgentTool } from '@/modules/agents/agents.tools';
import { AgentApprovalMode, AgentMode } from '@/modules/agents/enums/agent.enums';
import { toolOutputKey } from '@/modules/agents/tools/tool-output-store';
import { RedisService } from '@/services/redis/redis.service';
import { streamText } from 'ai';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as request from 'supertest';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

jest.mock('ai', () => ({
  ...jest.requireActual<Record<string, unknown>>('ai'),
  streamText: jest.fn(),
}));

type Tools = Record<string, { execute: (input: unknown, options: unknown) => Promise<unknown> }>;

interface Dispatched {
  id?: string;
  name?: string;
  status?: string;
  error?: string;
  duplicateOf?: string;
  rejectedAssetIds?: string[];
  lineageFallback?: boolean;
}

interface OverviewNode {
  id: string;
  kind: string;
  title: string;
  status: string | null;
  subagentId: string | null;
  parents: string[];
}

interface Overview {
  error?: string;
  status: string;
  endReason: string | null;
  counts: {
    runs: number;
    facts: number;
    candidates: { open: number; confirmed: number; ruledOut: number };
    findings: number;
    hints: number;
  };
  openCandidates: OverviewNode[];
  nodes: OverviewNode[];
  coverageMatrix?: { specialists: string[]; rows: Array<{ assetId: string; cells: Array<{ specialist: string; status: string }> }> };
}

interface Matrix {
  specialists: string[];
  rows: Array<{
    assetId: string;
    assetName: string;
    cells: Array<{ specialist: string; status: string; facts: number; candidates: number; findings: number }>;
  }>;
  page: number;
  total: number;
}

interface NodeRow {
  id: string;
  kind: string;
  title: string;
  status: string | null;
  subagentId: string | null;
  vulnerabilityId: string | null;
  data: Record<string, unknown>;
}

interface EdgeRow {
  fromId: string;
  toId: string;
  kind: string;
}

interface RunRow {
  id: string;
  name: string;
  status: string;
  metadata: { taskId?: string; exploration?: unknown } | null;
}

interface StreamOptions {
  tools: Tools;
  messages: Array<{ role: string; content: string }>;
  abortSignal?: AbortSignal;
}

interface ScriptContext {
  tools: Tools;
  args: Record<string, string>;
  signal?: AbortSignal;
  conversationId: string;
}

const SQL_ERROR = "You have an error in your SQL syntax near ''";

/**
 * The orchestrated exploration end to end on real Postgres and Redis. The test
 * plays the Agent-mode chat with its real tools (the exploration, todo and
 * subagent tools), and only the subagents' LLM is replaced: a script picked by
 * the [script:<name>] marker of the brief's objective calls the real tools of
 * its run (submit_result, propose_vulnerability), so the recorder, the review
 * service's evidence check, the verdicts and the coverage matrix all run.
 *
 * Proofs, by case of the plan (7.3):
 *  a. start_exploration empties the todos, set_todos / transition_todo work,
 *     a refused second start keeps the list.
 *  b. recon, then webapp-tester and network-tester after it: one Result per
 *     run, lineage edges, one node for a candidate and a fact both report.
 *  c. exploit-verifiers: a confirmed candidate (finding under it), a ruled out
 *     one ("Ruled out" fact), and one whose evidence is unverified stays open.
 *  d. a duplicate dispatch is refused with duplicateOf, allow_duplicate passes.
 *  e. a custom workspace agent is dispatchable and lands in the graph.
 *  f. the coverage matrix statuses, and a 404 for another user.
 *  g. prove_goal refuses an unverified finding, proves with the confirmed one
 *     and cancels the runs still going; the snapshot and graph routes.
 *  h. end_exploration ends the task exhausted.
 *  i. REST start / stop, and 409 on a second start.
 *  j. dispatch_subagent without an exploration writes no graph.
 */
describe('Exploration orchestrator', () => {
  jest.setTimeout(180_000);

  let app: TestApp;
  let workspaceId: string;
  let userId: string;
  let headers: Record<string, string>;
  let other: Awaited<ReturnType<typeof createUserWithWorkspace>>;
  let agentTool: AgentTool;
  let subagents: AgentsSubagentsService;
  let redis: RedisService;
  // a0, a1 the web host and the database host; a2, a3 for the custom and the blocked run; a4 untouched
  let assets: string[];
  let foreignAsset: string;
  const cleanup = { workspaceIds: [] as string[], userIds: [] as string[] };
  const conversationIds: string[] = [];

  const streamTextMock = streamText as unknown as jest.Mock;
  const scriptErrors: string[] = [];
  /** Redis keys of the tool outputs the scripts stored, deleted in afterAll */
  const outputKeys: string[] = [];

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async <T>(what: string, probe: () => Promise<T | false | null | undefined>, ms = 60_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
      await sleep(200);
    }
  };

  const rows = <T>(sql: string, params: unknown[] = []): Promise<T[]> => app.dataSource.query<T[]>(sql, params);
  const count = async (sql: string, params: unknown[]): Promise<number> => {
    const [row] = await rows<{ n: string }>(sql, params);
    return Number(row.n);
  };
  const nodesOf = (taskId: string) =>
    rows<NodeRow>(
      'SELECT id, kind, title, status, "subagentId", "vulnerabilityId", data FROM agent_exploration_nodes WHERE "taskId" = $1 ORDER BY "createdAt", id',
      [taskId],
    );
  const edgesOf = (taskId: string) =>
    rows<EdgeRow>('SELECT "fromId", "toId", kind FROM agent_exploration_edges WHERE "taskId" = $1', [taskId]);
  const taskOf = async (conversationId: string) => {
    const [task] = await rows<{ id: string; status: string; endReason: string | null }>(
      'SELECT id, status, "endReason" FROM agent_exploration_tasks WHERE "conversationId" = $1 ORDER BY "startedAt" DESC LIMIT 1',
      [conversationId],
    );
    return task;
  };
  const runsOf = (conversationId: string) =>
    rows<RunRow>('SELECT id, name, status, metadata FROM agent_subagents WHERE "conversationId" = $1 ORDER BY "createdAt"', [
      conversationId,
    ]);
  const todosOf = (conversationId: string) =>
    rows<{ id: string; content: string; status: string }>(
      'SELECT id, content, status FROM agent_conversation_todos WHERE "conversationId" = $1 ORDER BY "sortOrder"',
      [conversationId],
    );

  const newConversation = async () => {
    const id = randomUUID();
    await app.dataSource.query(
      'INSERT INTO agent_conversations (id, "workspaceId", "llmConfigId", "createdBy", metadata) VALUES ($1, $2, $3, $4, $5)',
      [id, workspaceId, randomUUID(), userId, JSON.stringify({ goal: 'Find what is wrong with the demo hosts' })],
    );
    conversationIds.push(id);
    return id;
  };

  /** What the Agent-mode chat run offers the orchestrator, built the way AgentsCompletionsService builds it */
  const chatTools = (conversationId: string): Tools => {
    const emitter = new EventEmitter();
    return {
      ...agentTool.getTools(
        workspaceId,
        userId,
        AgentMode.AGENT,
        emitter,
        conversationId,
        { userId, mode: AgentApprovalMode.AUTO },
        null,
        undefined,
        undefined,
        { role: 'chat' },
      ),
      ...agentTool.getTodoTools(workspaceId, conversationId, emitter),
      ...subagents.createTools({ conversationId, workspaceId, userId }),
    } as unknown as Tools;
  };

  const call = <T>(tools: Tools, name: string, input: unknown = {}): Promise<T> =>
    tools[name].execute(input, { toolCallId: randomUUID(), messages: [] }) as Promise<T>;
  /** A tool call a script makes: an error answer is a bug of the script */
  const mustCall = async <T extends object>(tools: Tools, name: string, input: unknown): Promise<T> => {
    const answer = await call<T & { error?: string }>(tools, name, input);
    if (answer.error) throw new Error(name + ' failed: ' + answer.error);
    return answer;
  };

  const dispatch = (
    tools: Tools,
    name: string,
    marker: string,
    extra: { assetIds?: string[]; after?: string[]; from?: string[]; parentIds?: string[]; allowDuplicate?: boolean } = {},
  ) =>
    call<Dispatched>(tools, 'dispatch_subagent', {
      name,
      objective: marker + ' Work on the assigned assets and report what you establish.',
      expected_output: 'The facts and candidate vulnerabilities, each with its evidence.',
      ...(extra.assetIds ? { asset_ids: extra.assetIds } : {}),
      ...(extra.after ? { after: extra.after } : {}),
      ...(extra.from ? { from: extra.from } : {}),
      ...(extra.parentIds ? { parent_ids: extra.parentIds } : {}),
      ...(extra.allowDuplicate ? { allow_duplicate: true } : {}),
    });
  const dispatched = async (...args: Parameters<typeof dispatch>): Promise<string> => {
    const answer = await dispatch(...args);
    if (!answer.id) throw new Error('Dispatch refused: ' + JSON.stringify(answer));
    return answer.id;
  };

  const overview = (tools: Tools) => call<Overview>(tools, 'get_exploration_overview');
  /** The runs are over and their Results are in the graph */
  const recorded = (taskId: string, runIds: string[]) =>
    until('the Results of ' + runIds.length + ' run(s)', async () => {
      const found = await count(
        "SELECT count(*) AS n FROM agent_exploration_nodes WHERE \"taskId\" = $1 AND data->>'result' = 'true' AND \"subagentId\" = ANY($2)",
        [taskId, runIds],
      );
      return found === runIds.length;
    });
  const runStatus = async (runId: string) => {
    const [run] = await rows<{ status: string }>('SELECT status FROM agent_subagents WHERE id = $1', [runId]);
    return run.status;
  };

  const storeOutput = (conversationId: string, runId: string, text: string) => {
    const key = toolOutputKey(conversationId, runId);
    outputKeys.push(key);
    return redis.cacheClient.set(key, text, 'EX', 3600);
  };

  /** The scripts of the subagents; the objective picks one: [script:name key=value ...] */
  const scripts: Record<string, (c: ScriptContext) => Promise<void>> = {
    recon: async ({ tools }) => {
      await mustCall(tools, 'submit_result', {
        outcome: 'done',
        summary: 'Mapped the demo hosts',
        facts: [
          { key: 'host:app', value: 'app.example.com serves a login form and a JSON API', asset_ids: [assets[0]] },
          { key: 'host:db', value: 'db.example.com answers on 5432', asset_ids: [assets[1]] },
        ],
        open_questions: ['Is there a staging host?'],
      });
    },
    web: async ({ tools }) => {
      await mustCall(tools, 'submit_result', {
        outcome: 'done',
        summary: 'Tested the web application',
        facts: [{ key: 'tech:nginx', value: 'nginx 1.18 behind a CDN', asset_ids: [assets[0]] }],
        findings: [
          { title: 'SQL injection in /login', severity: 'high', class: 'sqli', location: 'POST /login user', asset_ids: [assets[0]], evidence: SQL_ERROR },
          { title: 'Reflected XSS in /search', severity: 'medium', class: 'xss', location: 'GET /search q', asset_ids: [assets[0]] },
          { title: 'Weak TLS ciphers accepted', severity: 'low', class: 'tls', location: '443', asset_ids: [assets[0]] },
        ],
      });
    },
    net: async ({ tools }) => {
      await mustCall(tools, 'submit_result', {
        outcome: 'done',
        summary: 'Assessed the exposed services',
        facts: [
          { key: 'tech:nginx', value: 'Nginx 1.18 (banner)', asset_ids: [assets[0]] },
          { key: 'port:db:5432', value: 'postgres 5432 is reachable', asset_ids: [assets[1]] },
        ],
        findings: [
          { title: 'TLS 1.0 and weak ciphers', severity: 'low', class: 'tls', location: '443', asset_ids: [assets[0]] },
          { title: 'Postgres exposed to the internet', severity: 'high', class: 'exposure', location: 'tcp/5432', asset_ids: [assets[1]] },
        ],
      });
    },
    'verify-confirm': async ({ tools, args, conversationId }) => {
      const runId = randomUUID();
      await storeOutput(conversationId, runId, 'HTTP/1.1 500 Internal Server Error\n' + SQL_ERROR + '\n');
      const proposed = await mustCall<{ exploration?: { findingId?: string } }>(tools, 'propose_vulnerability', {
        assetId: assets[0],
        name: 'SQL injection in the login form',
        severity: 'high',
        description: 'The user parameter of POST /login reaches an SQL query.',
        evidence: {
          requests: ["POST /login user=' OR 1=1--"],
          responses: [SQL_ERROR],
          baseline: 'POST /login user=bob returned 401 without an SQL error',
          citations: [{ runId, quote: SQL_ERROR }],
        },
        toolCallIds: [runId],
      });
      if (!proposed.exploration?.findingId) throw new Error('No finding recorded: ' + JSON.stringify(proposed));
      await mustCall(tools, 'submit_result', {
        outcome: 'done',
        summary: 'Confirmed the SQL injection with a negative control',
        facts: [{ key: 'verified:sqli', value: 'The login SQL injection is exploitable', asset_ids: [assets[0]] }],
        verdict: { candidate_id: args.candidate, status: 'confirmed', evidence: SQL_ERROR },
      });
    },
    'verify-ruled-out': async ({ tools, args }) => {
      await mustCall(tools, 'submit_result', {
        outcome: 'done',
        summary: 'The database port is filtered from the internet',
        facts: [{ key: 'verified:db-filtered', value: 'A firewall drops 5432 from outside', asset_ids: [assets[1]] }],
        verdict: { candidate_id: args.candidate, status: 'ruled_out', evidence: 'nc -vz db.example.com 5432 timed out from the public network' },
      });
    },
    'verify-unverified': async ({ tools, args, conversationId }) => {
      const runId = randomUUID();
      await storeOutput(conversationId, runId, 'HTTP/1.1 200 OK\nthe page echoed nothing special\n');
      const proposed = await mustCall<{ exploration?: { findingId?: string } }>(tools, 'propose_vulnerability', {
        assetId: assets[0],
        name: 'Reflected XSS in /search',
        severity: 'medium',
        description: 'The q parameter of GET /search is reflected.',
        evidence: {
          requests: ['GET /search?q=<script>1</script>'],
          responses: ['<script>1</script> in the page'],
          baseline: 'GET /search?q=bob returned the term escaped',
          citations: [{ runId, quote: 'a quote no stored output contains' }],
        },
        toolCallIds: [runId],
      });
      if (!proposed.exploration?.findingId) throw new Error('No finding recorded: ' + JSON.stringify(proposed));
      await mustCall(tools, 'submit_result', {
        outcome: 'partial',
        summary: 'The evidence could not be checked',
        verdict: { candidate_id: args.candidate, status: 'inconclusive', evidence: 'The reflected payload was not found in the stored output' },
      });
    },
    hold: async ({ tools, signal }) => {
      // Holds until the run is cancelled (a proven goal, a stop or afterAll)
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        signal?.addEventListener('abort', () => resolve());
      });
      if (signal?.aborted) return;
      await mustCall(tools, 'submit_result', { outcome: 'done', summary: 'Retested the login form' });
    },
    custom: async ({ tools }) => {
      await mustCall(tools, 'submit_result', {
        outcome: 'partial',
        summary: 'Probed the admin host as far as the access allowed',
        facts: [{ key: 'custom:note', value: 'The admin host redirects to a login page', asset_ids: [assets[2]] }],
        findings: [{ title: 'Admin login exposed', severity: 'low', asset_ids: [assets[2]] }],
      });
    },
    blocked: async ({ tools }) => {
      await mustCall(tools, 'submit_result', { outcome: 'blocked', summary: 'The host drops every probe' });
    },
    simple: async ({ tools }) => {
      await mustCall(tools, 'submit_result', {
        outcome: 'done',
        summary: 'Listed the hosts',
        facts: [{ key: 'host:plain', value: 'A host nobody explores', asset_ids: [assets[3]] }],
      });
    },
  };

  /** The script a run follows: named in the objective, inside the task block of its brief */
  const runScript = async (options: StreamOptions): Promise<void> => {
    const task = /<task>([\s\S]*?)<\/task>/.exec(options.messages[options.messages.length - 1]?.content ?? '')?.[1] ?? '';
    const marker = /\[script:([a-z-]+)([^\]]*)\]/.exec(task);
    if (!marker) throw new Error('No script marker in the task: ' + task.slice(0, 200));
    const script = scripts[marker[1]];
    if (!script) throw new Error('Unknown script ' + marker[1]);
    const args = Object.fromEntries([...marker[2].matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
    // The conversation of the run: the stored outputs are looked up by it
    await script({ tools: options.tools, args, signal: options.abortSignal, conversationId: args.conversation });
  };

  beforeAll(async () => {
    app = await createTestApp();
    agentTool = app.app.get(AgentTool);
    subagents = app.app.get(AgentsSubagentsService);
    redis = app.app.get(RedisService);

    const fixture = await createUserWithWorkspace(app.server, 'orchestrator');
    workspaceId = fixture.workspace.id;
    userId = fixture.user.userId;
    headers = fixture.headers;
    other = await createUserWithWorkspace(app.server, 'orchestrator-other');
    cleanup.workspaceIds.push(workspaceId, other.workspace.id);
    cleanup.userIds.push(userId, other.user.userId);

    const targets = async (h: Record<string, string>, wsId: string, count: number) => {
      const stamp = Date.now();
      await request(app.server)
        .post('/api/targets/bulk')
        .set(h)
        .send({ targets: Array.from({ length: count }, (_, i) => ({ value: 'e2e-orch-' + stamp + '-' + i + '.example.com', type: 'DOMAIN' })) })
        .expect(201);
      const found = await rows<{ id: string }>('SELECT id FROM assets WHERE "workspaceId" = $1 ORDER BY value', [wsId]);
      return found.map((r) => r.id);
    };
    assets = await targets(headers, workspaceId, 5);
    foreignAsset = (await targets(other.headers, other.workspace.id, 1))[0];

    // No provider is configured in the test database: a fake connection and model
    const fakeConfig = { id: randomUUID(), provider: 'openai', model: 'gpt-test', maxSteps: 20 };
    jest.spyOn(AgentsConfigService.prototype, 'resolveSubagentLLMConfig').mockResolvedValue(fakeConfig as never);
    jest.spyOn(AgentsConfigService.prototype, 'createLanguageModel').mockResolvedValue({} as never);

    streamTextMock.mockImplementation((options: StreamOptions) => {
      const finished = runScript(options).catch((error: unknown) => {
        scriptErrors.push(String(error));
        throw error;
      });
      const steps = finished.then(() => [{ usage: { inputTokens: 100, outputTokens: 20 }, toolCalls: [], content: [], text: '' }]);
      const text = finished.then(() => 'done');
      // The runner awaits the steps first and never reads the text of a run that failed
      steps.catch(() => undefined);
      text.catch(() => undefined);
      return { steps, text };
    });
  });

  afterAll(async () => {
    if (!app) return;
    // Cancel the runs still held and wait (bounded) until none is left going,
    // so no run writes into a conversation that is deleted below
    for (const id of conversationIds) {
      await subagents.cancelForConversation(id).catch(() => 0);
    }
    if (conversationIds.length > 0) {
      await until('the held runs to end', async () => {
        const going = await count(
          "SELECT count(*) AS n FROM agent_subagents WHERE \"conversationId\" = ANY($1) AND status IN ('pending', 'in_progress')",
          [conversationIds],
        );
        return going === 0;
      }, 15_000).catch(() => undefined);
    }
    jest.restoreAllMocks();
    if (outputKeys.length > 0) await redis.cacheClient.del(...outputKeys);
    for (const id of conversationIds) {
      await app.dataSource.query('DELETE FROM agent_conversations WHERE id = $1', [id]);
    }
    await cleanupE2eData(app.dataSource, cleanup);
    await closeTestApp(app.app);
  });

  afterEach(() => {
    // Drained, so one failing script is reported by its own test only
    const errors = scriptErrors.splice(0);
    expect(errors).toEqual([]);
  });

  // The cases (a) to (g) share one conversation and exploration, and run in order
  describe('one exploration, from the goal to the proof', () => {
    let conversationId: string;
    let chat: Tools;
    let taskId: string;
    let reconRun: string;
    let webRun: string;
    let netRun: string;
    let heldRuns: string[];
    const verifiers = {} as Record<'confirm' | 'ruledOut' | 'unverified', string>;
    const candidates = {} as Record<'sqli' | 'xss' | 'postgres', string>;

    beforeAll(async () => {
      conversationId = await newConversation();
      chat = chatTools(conversationId);
    });

    it('(a) starts empty, keeps the todos it is given and refuses a second start', async () => {
      await call(chat, 'set_todos', { todos: ['An old todo', 'Another old todo'] });
      expect(await todosOf(conversationId)).toHaveLength(2);

      const started = await call<{ taskId?: string; error?: string }>(chat, 'start_exploration', {
        goal: 'Find the exploitable weaknesses of the demo hosts',
      });
      expect(started.error).toBeUndefined();
      taskId = started.taskId as string;
      expect(await todosOf(conversationId)).toEqual([]);
      expect(await taskOf(conversationId)).toMatchObject({ id: taskId, status: 'running' });

      const set = await call<{ success: boolean; todos: Array<{ id: string }> }>(chat, 'set_todos', {
        todos: ['Map the surface', 'Verify every candidate', 'Report'],
      });
      expect(set.success).toBe(true);
      const [first] = set.todos;
      expect((await call<{ success: boolean }>(chat, 'transition_todo', { id: first.id, status: 'in_progress' })).success).toBe(true);
      expect((await call<{ success: boolean }>(chat, 'transition_todo', { id: first.id, status: 'completed' })).success).toBe(true);
      const second = set.todos[1];
      expect((await call<{ success: boolean }>(chat, 'transition_todo', { id: second.id, status: 'in_progress' })).success).toBe(true);
      expect((await call<{ success: boolean }>(chat, 'append_todo', { content: 'Check the staging host' })).success).toBe(true);

      const again = await call<{ error?: string }>(chat, 'start_exploration', { goal: 'Start another exploration' });
      expect(again.error).toEqual(expect.any(String));
      expect((await todosOf(conversationId)).map((t) => [t.content, t.status])).toEqual([
        ['Map the surface', 'completed'],
        ['Verify every candidate', 'in_progress'],
        ['Report', 'pending'],
        ['Check the staging host', 'pending'],
      ]);
      expect(await count('SELECT count(*) AS n FROM agent_exploration_tasks WHERE "conversationId" = $1', [conversationId])).toBe(1);
    });

    it('(b) records one Result per run, with lineage edges, and one node for what two runs both report', async () => {
      reconRun = await dispatched(chat, 'recon', '[script:recon]', { assetIds: [assets[0], assets[1]] });
      await recorded(taskId, [reconRun]);
      const reconFact = (await overview(chat)).nodes.find((n) => n.title.startsWith('app.example.com'));
      expect(reconFact).toBeDefined();

      const web = await dispatch(chat, 'webapp-tester', '[script:web]', {
        assetIds: [assets[0], foreignAsset],
        after: [reconRun],
        from: [reconRun],
        parentIds: [reconFact?.id as string],
      });
      expect(web.rejectedAssetIds).toEqual([foreignAsset]);
      expect(web.id).toEqual(expect.any(String));
      webRun = web.id as string;
      netRun = await dispatched(chat, 'network-tester', '[script:net]', { assetIds: [assets[0], assets[1]], after: [reconRun] });
      await recorded(taskId, [reconRun, webRun, netRun]);

      const nodes = await nodesOf(taskId);
      const results = nodes.filter((n) => n.data.result === true);
      expect(results.map((r) => r.subagentId).sort()).toEqual([reconRun, webRun, netRun].sort());
      expect(results.map((r) => r.data.specialist).sort()).toEqual(['network-tester', 'recon', 'webapp-tester']);
      const resultOf = (runId: string) => results.find((r) => r.subagentId === runId)?.id;

      // The TLS candidate and the nginx fact come from both runs: one node each
      const candidateNodes = nodes.filter((n) => n.kind === 'candidate');
      expect(candidateNodes.map((n) => n.title).filter((t) => /TLS|ciphers/.test(t))).toHaveLength(1);
      expect(candidateNodes).toHaveLength(4);
      expect(nodes.filter((n) => n.data.key === 'tech:nginx')).toHaveLength(1);
      const tls = candidateNodes.find((n) => /TLS|ciphers/.test(n.title));
      const edges = await edgesOf(taskId);
      const intoTls = edges.filter((e) => e.toId === tls?.id);
      expect(intoTls.map((e) => e.kind).sort()).toEqual(['derived_from', 'yields']);
      expect(new Set(intoTls.map((e) => e.fromId))).toEqual(new Set([resultOf(webRun), resultOf(netRun)]));

      // Lineage: the goal for recon, the parent fact and the run it followed for the web run
      const goal = nodes.find((n) => n.kind === 'goal');
      expect(edges).toEqual(
        expect.arrayContaining([
          { fromId: goal?.id, toId: resultOf(reconRun), kind: 'derived_from' },
          { fromId: reconFact?.id, toId: resultOf(webRun), kind: 'derived_from' },
          { fromId: resultOf(reconRun), toId: resultOf(webRun), kind: 'derived_from' },
          { fromId: resultOf(reconRun), toId: resultOf(netRun), kind: 'derived_from' },
        ]),
      );
      const found = await overview(chat);
      candidates.sqli = found.openCandidates.find((c) => c.title === 'SQL injection in /login')?.id as string;
      candidates.xss = found.openCandidates.find((c) => c.title === 'Reflected XSS in /search')?.id as string;
      candidates.postgres = found.openCandidates.find((c) => c.title === 'Postgres exposed to the internet')?.id as string;
      expect(Object.values(candidates).every(Boolean)).toBe(true);
      expect(found.counts).toMatchObject({ runs: 3, candidates: { open: 4, confirmed: 0, ruledOut: 0 } });
    });

    it('(c) settles the candidates: one confirmed, one ruled out, one left open on unverified evidence', async () => {
      const verify = (marker: string, candidate: string, from: string, asset: string) =>
        dispatched(chat, 'exploit-verifier', '[script:' + marker + ' candidate=' + candidate + ' conversation=' + conversationId + ']', {
          assetIds: [asset],
          from: [from],
          parentIds: [candidate],
        });
      verifiers.confirm = await verify('verify-confirm', candidates.sqli, webRun, assets[0]);
      verifiers.ruledOut = await verify('verify-ruled-out', candidates.postgres, netRun, assets[1]);
      verifiers.unverified = await verify('verify-unverified', candidates.xss, webRun, assets[0]);
      await recorded(taskId, Object.values(verifiers));
      await until('the verdicts', async () => {
        const [{ n }] = await rows<{ n: string }>(
          "SELECT count(*) AS n FROM agent_exploration_edges WHERE \"taskId\" = $1 AND kind = 'verifies'",
          [taskId],
        );
        return Number(n) === 2;
      });

      const nodes = await nodesOf(taskId);
      const edges = await edgesOf(taskId);
      const resultOf = (runId: string) => nodes.find((n) => n.data.result === true && n.subagentId === runId)?.id;
      const statusOf = (id: string) => nodes.find((n) => n.id === id)?.status;

      // Confirmed: the finding of the verifier hangs under the candidate, and its Result verifies it
      expect(statusOf(candidates.sqli)).toBe('confirmed');
      const sqli = nodes.find((n) => n.kind === 'finding' && n.title === 'SQL injection in the login form');
      expect(sqli).toMatchObject({ subagentId: verifiers.confirm });
      expect(sqli?.vulnerabilityId).toBeTruthy();
      expect(sqli?.data).toMatchObject({ evidenceVerdict: 'evidence_checked', severity: 'high' });
      expect(edges).toEqual(
        expect.arrayContaining([
          { fromId: candidates.sqli, toId: sqli?.id, kind: 'proves' },
          { fromId: resultOf(verifiers.confirm), toId: candidates.sqli, kind: 'verifies' },
        ]),
      );

      // Ruled out: a fact says so, and the verifier's Result verifies it
      expect(statusOf(candidates.postgres)).toBe('ruled_out');
      expect(nodes.find((n) => n.kind === 'fact' && n.title === 'Ruled out: Postgres exposed to the internet')).toBeDefined();
      expect(edges).toContainEqual({ fromId: resultOf(verifiers.ruledOut), toId: candidates.postgres, kind: 'verifies' });

      // Unverified evidence: the finding is recorded under the candidate, which stays open
      expect(statusOf(candidates.xss)).toBe('open');
      const xss = nodes.find((n) => n.kind === 'finding' && n.title === 'Reflected XSS in /search');
      expect(xss?.data.evidenceVerdict).toBe('unverified');
      expect(edges).toContainEqual({ fromId: candidates.xss, toId: xss?.id, kind: 'proves' });
      expect(edges.filter((e) => e.kind === 'verifies' && e.toId === candidates.xss)).toEqual([]);

      const found = await overview(chat);
      expect(found.counts).toMatchObject({ findings: 2, candidates: { open: 2, confirmed: 1, ruledOut: 1 } });
    });

    it('(d) refuses a duplicate dispatch with duplicateOf, and lets allow_duplicate through', async () => {
      const first = await dispatched(chat, 'webapp-tester', '[script:hold]', { assetIds: [assets[1]] });
      await until('the held run to start', async () => (await runStatus(first)) === 'in_progress');

      const again = await dispatch(chat, 'webapp-tester', '[script:hold]', { assetIds: [assets[1]] });
      expect(again.id).toBeUndefined();
      expect(again.duplicateOf).toBe(first);
      expect(again.error).toEqual(expect.any(String));

      const allowed = await dispatch(chat, 'webapp-tester', '[script:hold]', { assetIds: [assets[1]], allowDuplicate: true });
      expect(allowed.id).toBeDefined();
      expect(allowed.id).not.toBe(first);
      heldRuns = [first, allowed.id as string];
      expect((await runsOf(conversationId)).filter((r) => r.name === 'webapp-tester' && r.metadata?.taskId === taskId)).toHaveLength(3);
    });

    it('(e) dispatches a custom workspace agent and puts its result in the graph', async () => {
      await request(app.server)
        .post('/api/agents/definitions')
        .set(headers)
        .send({
          name: 'custom-prober',
          title: 'Custom prober',
          description: 'Probes an admin host with read-only lookups',
          mode: 'subagent',
          scope: 'workspace',
          systemPrompt: '# Custom prober\nLook the assigned asset up and report.',
          metadata: { tools: ['query_attack_surface'] },
        })
        .expect(201);

      const run = await dispatched(chat, 'custom-prober', '[script:custom]', { assetIds: [assets[2]] });
      const blockedRun = await dispatched(chat, 'webapp-tester', '[script:blocked]', { assetIds: [assets[3]] });
      await recorded(taskId, [run, blockedRun]);

      const nodes = await nodesOf(taskId);
      const result = nodes.find((n) => n.data.result === true && n.subagentId === run);
      expect(result?.data).toMatchObject({ specialist: 'custom-prober', outcome: 'partial' });
      expect(nodes.filter((n) => n.subagentId === run).map((n) => n.title)).toEqual(
        expect.arrayContaining(['The admin host redirects to a login page', 'Admin login exposed']),
      );
    });

    it('(f) reports the coverage matrix of the runs, and hides it from another user', async () => {
      const res = await request(app.server)
        .get('/api/agents/conversations/' + conversationId + '/exploration/coverage')
        .set(headers)
        .expect(200);
      const matrix = res.body as Matrix;

      expect([...matrix.specialists].sort()).toEqual(
        ['custom-prober', 'exploit-verifier', 'network-tester', 'recon', 'webapp-tester'].sort(),
      );
      expect(matrix.total).toBe(4);
      const statusAt = (asset: string) =>
        Object.fromEntries(matrix.rows.find((r) => r.assetId === asset)?.cells.map((c) => [c.specialist, c.status]) ?? []);
      expect(statusAt(assets[0])).toEqual({
        recon: 'done',
        'webapp-tester': 'done',
        'network-tester': 'done',
        'exploit-verifier': 'done',
        'custom-prober': 'not_run',
      });
      // The run still going on the database host beats the finished ones
      expect(statusAt(assets[1])).toEqual({
        recon: 'done',
        'webapp-tester': 'running',
        'network-tester': 'done',
        'exploit-verifier': 'done',
        'custom-prober': 'not_run',
      });
      expect(statusAt(assets[2])).toMatchObject({ 'custom-prober': 'partial', recon: 'not_run' });
      expect(statusAt(assets[3])).toMatchObject({ 'webapp-tester': 'blocked', recon: 'not_run' });
      expect(matrix.rows.find((r) => r.assetId === assets[4])).toBeUndefined();
      const cell = (asset: string, specialist: string) =>
        matrix.rows.find((r) => r.assetId === asset)?.cells.find((c) => c.specialist === specialist);
      expect(cell(assets[0], 'recon')).toMatchObject({ facts: 1, candidates: 0, findings: 0 });
      expect(cell(assets[2], 'custom-prober')).toMatchObject({ facts: 1, candidates: 1, findings: 0 });
      expect(cell(assets[0], 'exploit-verifier')).toMatchObject({ findings: 2 });

      // The orchestrator reads the same matrix in its overview
      const glance = (await overview(chat)).coverageMatrix;
      expect(glance?.rows.find((r) => r.assetId === assets[2])?.cells).toEqual([
        expect.objectContaining({ specialist: 'custom-prober', status: 'partial' }),
      ]);

      await request(app.server)
        .get('/api/agents/conversations/' + conversationId + '/exploration/coverage')
        .set(other.headers)
        .expect(404);
    });

    it('(g) refuses to prove with an unverified finding, proves with the confirmed one and cancels the runs still going', async () => {
      const found = await overview(chat);
      const findingNamed = (title: string) => found.nodes.find((n) => n.kind === 'finding' && n.title === title)?.id as string;

      const refused = await call<{ proven?: boolean; reason?: string }>(chat, 'prove_goal', { findingIds: [findingNamed('Reflected XSS in /search')] });
      expect(refused).toMatchObject({ proven: false, reason: expect.stringContaining('no verified evidence') });
      const notAFinding = await call<{ proven?: boolean; reason?: string }>(chat, 'prove_goal', { findingIds: [candidates.sqli] });
      expect(notAFinding).toMatchObject({ proven: false, reason: expect.stringContaining('is not a finding') });
      expect(await taskOf(conversationId)).toMatchObject({ status: 'running' });
      expect(await Promise.all(heldRuns.map(runStatus))).toEqual(['in_progress', 'in_progress']);

      const proven = await call<{ proven?: boolean }>(chat, 'prove_goal', {
        findingIds: [findingNamed('SQL injection in the login form')],
        summary: 'The login form is injectable',
      });
      expect(proven.proven).toBe(true);
      expect(await taskOf(conversationId)).toMatchObject({ id: taskId, status: 'proven', endReason: 'The login form is injectable' });
      await until('the held runs to be cancelled', async () => (await Promise.all(heldRuns.map(runStatus))).every((s) => s === 'cancelled'));

      const snapshot = await request(app.server)
        .get('/api/agents/conversations/' + conversationId + '/exploration')
        .set(headers)
        .expect(200);
      expect((snapshot.body as { task: Record<string, unknown> }).task).toMatchObject({
        id: taskId,
        status: 'proven',
        // The two open candidates of the web runs, and the custom agent's
        counts: { findings: 2, candidates: { open: 3, confirmed: 1, ruledOut: 1 } },
      });
      const graph = await request(app.server)
        .get('/api/agents/conversations/' + conversationId + '/exploration/graph?limit=3')
        .set(headers)
        .expect(200);
      expect((graph.body as { nodes: unknown[]; hasNextPage: boolean }).nodes).toHaveLength(3);
      expect((graph.body as { hasNextPage: boolean }).hasNextPage).toBe(true);
      await request(app.server)
        .get('/api/agents/conversations/' + conversationId + '/exploration')
        .set(other.headers)
        .expect(404);
      const ended = await overview(chat);
      expect(ended).toMatchObject({ status: 'proven', endReason: 'The login form is injectable' });
    });
  });

  it('(h) ends an exploration as exhausted when nothing is left to try', async () => {
    const conversationId = await newConversation();
    const chat = chatTools(conversationId);
    const started = await call<{ taskId: string }>(chat, 'start_exploration', { goal: 'Check the web host for exposed admin pages' });
    const run = await dispatched(chat, 'recon', '[script:recon]', { assetIds: [assets[0]] });
    await recorded(started.taskId, [run]);

    const ended = await call<{ ended?: boolean; status?: string }>(chat, 'end_exploration', {
      reason: 'The web host was mapped and nothing worth testing is left',
    });

    expect(ended).toEqual({ ended: true, status: 'exhausted' });
    expect(await taskOf(conversationId)).toMatchObject({
      status: 'exhausted',
      endReason: 'The web host was mapped and nothing worth testing is left',
    });
    expect(await call(chat, 'end_exploration', { reason: 'Ending it a second time' })).toHaveProperty('error');
    expect(await overview(chat)).toMatchObject({ status: 'exhausted' });
  });

  it('(i) starts and stops over REST, answers 409 to a second start and stops the runs', async () => {
    const conversationId = await newConversation();
    const path = '/api/agents/conversations/' + conversationId + '/exploration';
    const started = await request(app.server).post(path).set(headers).send({ goal: 'Look for forgotten admin consoles' }).expect(201);
    const taskId = (started.body as { taskId: string }).taskId;
    expect(await taskOf(conversationId)).toMatchObject({ id: taskId, status: 'running' });
    await request(app.server).post(path).set(headers).send({ goal: 'Look again' }).expect(409);

    const run = await dispatched(chatTools(conversationId), 'webapp-tester', '[script:hold]', { assetIds: [assets[0]] });
    await until('the held run to start', async () => (await runStatus(run)) === 'in_progress');
    await request(app.server).post(path + '/stop').set(headers).expect(200);

    expect(await taskOf(conversationId)).toMatchObject({ id: taskId, status: 'stopped' });
    await until('the held run to be cancelled', async () => (await runStatus(run)) === 'cancelled');
    await request(app.server).post(path + '/stop').set(headers).expect(404);
    await request(app.server).post(path).set(other.headers).send({ goal: 'Not my conversation' }).expect(404);
    await request(app.server).post(path).set(headers).send({ goal: 'A fresh exploration' }).expect(201);
    // Left running it would outlive the spec
    await request(app.server).post(path + '/stop').set(headers).expect(200);
    expect(await taskOf(conversationId)).toMatchObject({ status: 'stopped' });
  });

  it('(j) writes no graph and no task id for a dispatch outside an exploration', async () => {
    const conversationId = await newConversation();
    const chat = chatTools(conversationId);

    const reply = await dispatch(chat, 'recon', '[script:simple]', { assetIds: [assets[3]] });
    expect(reply.id).toBeDefined();
    expect(reply).not.toHaveProperty('rejectedAssetIds');
    await until('the run to finish', async () => (await runStatus(reply.id as string)) === 'completed');
    await sleep(1_000);

    const [run] = await runsOf(conversationId);
    expect(run.metadata).not.toHaveProperty('taskId');
    expect(run.metadata).not.toHaveProperty('exploration');
    expect(await count('SELECT count(*) AS n FROM agent_exploration_tasks WHERE "conversationId" = $1', [conversationId])).toBe(0);
    expect(
      await count(
        'SELECT count(*) AS n FROM agent_exploration_nodes WHERE "subagentId" = $1',
        [reply.id],
      ),
    ).toBe(0);
    await request(app.server)
      .get('/api/agents/conversations/' + conversationId + '/exploration/coverage')
      .set(headers)
      .expect(404);
  });
});
