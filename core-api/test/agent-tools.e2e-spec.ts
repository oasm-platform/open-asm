// First: AppModule loads the module graph in the order main.ts does, so the
// agents files below are already evaluated when this spec imports them.
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import {
  AgentTool,
  MCP_TOOLS,
  TOOL_PERMISSIONS,
} from '@/modules/agents/agents.tools';
import type { DataSource } from 'typeorm';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

type Runnable = {
  execute: (
    input: unknown,
    options: { toolCallId: string; messages: never[] },
  ) => Promise<unknown>;
};
type Tools = Record<string, Runnable>;

const call = { toolCallId: 'e2e-call', messages: [] };
// A key holding every permission: the MCP ceiling never refuses a tool
const allPermissions = () => Promise.resolve(['*']);

/**
 * The agent's tool set as the running app builds it: the @AgentFunction
 * classes resolved from the real Nest container, called against Postgres.
 *
 * Proofs:
 *  1. Every built-in tool, the MCP surface and the per-run families are
 *     built from the decorated classes of the running app.
 *  2. A lookup runs through the real services for the workspace's owner.
 *  3. The same lookup is refused to a user who is not a member.
 *  4. The MCP tools run unwrapped (no user, no approval flow).
 */
describe('Agent tools in the running app', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let dataSource: DataSource;
  let agentTool: AgentTool;
  let workspaceId: string;
  let userId: string;
  let outsiderId: string;
  let outsiderWorkspaceId: string;
  let projectId: string;
  const targetValue = `e2e-agent-tools-${Date.now()}.example.com`;
  const outsiderTargetValue = `e2e-agent-tools-outsider-${Date.now()}.example.com`;

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;
    agentTool = app.app.get(AgentTool);

    const ctx = await createUserWithWorkspace(app.server, 'agent-tools');
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;
    // The outsider owns another workspace, with a target of its own
    const outsider = await createUserWithWorkspace(
      app.server,
      'agent-tools-outsider',
    );
    outsiderId = outsider.user.userId;
    outsiderWorkspaceId = outsider.workspace.id;

    const insertTarget = (value: string, workspace: string) =>
      dataSource.query(
        `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN')`,
        [value, workspace],
      );
    await insertTarget(targetValue, workspaceId);
    await insertTarget(outsiderTargetValue, outsiderWorkspaceId);
    const [project] = await dataSource.query<Array<{ id: string }>>(
      `INSERT INTO projects (name, "workspaceId") VALUES ('e2e-agent-tools', $1) RETURNING id`,
      [workspaceId],
    );
    projectId = project.id;
  });

  afterAll(async () => {
    if (!app) return;
    await cleanupE2eData(dataSource, {
      workspaceIds: [workspaceId, outsiderWorkspaceId].filter(Boolean),
      userIds: [userId, outsiderId].filter(Boolean),
    });
    await closeTestApp(app.app);
  });

  it('builds every tool from the decorated classes of the container', () => {
    const ask = Object.keys(agentTool.getTools(workspaceId, userId, AgentMode.ASK));
    const agent = Object.keys(
      agentTool.getTools(workspaceId, userId, AgentMode.AGENT, undefined, 'c1'),
    );

    // The attack surface lookups are one tool now (query_attack_surface).
    // Adding or removing a read-only tool means updating this list
    expect([...ask].sort()).toEqual([
      'describe_attack_surface',
      'display_available_tools',
      'enumerate_open_issues',
      'gather_statistics',
      'inspect_issue',
      'inspect_pipeline_tool',
      'inspect_project',
      'investigate_vulnerability',
      'list_active_workers',
      'list_pipeline_tools',
      'list_project_assets',
      'list_project_runs',
      'list_projects',
      'list_tool_config_profiles',
      'list_workflow_templates',
      'query_attack_surface',
      'read_project_file',
      'retrieve_web_page',
      'review_jobs',
    ]);
    expect(agent).toEqual(
      expect.arrayContaining([
        ...ask,
        'create_project',
        'propose_vulnerability',
        'execute_remote_command',
        'read_tool_output',
      ]),
    );
    expect(agent.filter((name) => !(name in TOOL_PERMISSIONS))).toEqual([]);
    expect(Object.keys(agentTool.getMcpTools(workspaceId, allPermissions)).sort()).toEqual(
      [...MCP_TOOLS].sort(),
    );
    expect(Object.keys(agentTool.getTodoTools(workspaceId, 'c1'))).toEqual([
      'set_todos',
      'append_todo',
      'transition_todo',
    ]);
    expect(Object.keys(agentTool.getMemoryTools(workspaceId, userId, 'c1'))).toEqual([
      'stm_write',
      'stm_read',
      'stm_list',
      'ltm_write',
      'ltm_read',
      'ltm_delete',
    ]);
    expect(
      Object.keys(agentTool.getArtifactTools(workspaceId, userId, 'c1')),
    ).toEqual(['save_file', 'save_template']);
  });

  it("runs a lookup through the real services for the workspace's owner", async () => {
    const tools = agentTool.getTools(workspaceId, userId, AgentMode.ASK) as Tools;

    const result = await tools.query_attack_surface.execute(
      { queries: { targets: { from: 'targets', select: ['value'], window: null } } },
      call,
    );

    expect(result).not.toHaveProperty('error');
    expect(result).toMatchObject({ data: { targets: { rows: expect.any(Array) } } });
    const { rows } = (result as { data: { targets: { rows: Array<{ value: string }> } } })
      .data.targets;
    const values = rows.map((row) => row.value);
    expect(values).toContain(targetValue);
    // Another workspace's target never shows up
    expect(values).not.toContain(outsiderTargetValue);
  });

  it('refuses the same lookup to a user who is not a member', async () => {
    const tools = agentTool.getTools(workspaceId, outsiderId, AgentMode.ASK) as Tools;

    await expect(
      tools.query_attack_surface.execute({ queries: { targets: { from: 'targets' } } }, call),
    ).resolves.toEqual({
      error: expect.stringContaining('not a member'),
    });
  });

  it('serves the MCP tools unwrapped', async () => {
    const tools = agentTool.getMcpTools(workspaceId, allPermissions) as Tools;

    const result = await tools.list_projects.execute({}, call);

    expect(result).not.toHaveProperty('error');
    expect(result).toMatchObject({ data: expect.any(Array) });
    expect((result as { data: Array<{ id: string }> }).data.map((p) => p.id)).toContain(
      projectId,
    );
  });
});
