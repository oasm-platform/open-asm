import { ForbiddenError } from '@/common/errors/domain.errors';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import type { Tool } from 'ai';
import { agentFunctionsWith } from '../agents.tools.testing';
import { ExplorationControlTools, POLL_MS, WAIT_FOR_EXPLORATION_MS } from './exploration-control.tools';

const call = (tool: Tool, input: unknown) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, { toolCallId: 't1', messages: [] });

const ASSET = '33333333-3333-4333-8333-333333333333';

function setup(goal: string | null = 'Find every admin panel') {
  const exploration = {
    start: jest.fn().mockResolvedValue({ taskId: 't1', goalNodeId: 'g1', scopeSize: null }),
    taskOfConversation: jest.fn().mockResolvedValue({ taskId: 't1', workspaceId: 'w1', status: 'running' }),
    overview: jest.fn(),
    runningTaskOfConversation: jest.fn().mockResolvedValue({ taskId: 't1', workspaceId: 'w1' }),
    addHint: jest.fn().mockResolvedValue({ id: 'h1' }),
  };
  const conversationRepository = {
    findOne: jest.fn().mockResolvedValue({ id: 'c1', metadata: { goal } }),
  };
  const tools = (exploration_: { role: 'chat'; enabled: boolean } | undefined) =>
    agentFunctionsWith(
      ExplorationControlTools,
      { exploration, conversationRepository },
      { userId: 'u1', conversationId: 'c1', mode: AgentMode.AGENT, exploration: exploration_ },
    );
  return { exploration, conversationRepository, tools };
}

describe('start_exploration', () => {
  it('is offered in a chat turn only when the workspace switched the engine on', () => {
    const { tools } = setup();
    expect(Object.keys(tools({ role: 'chat', enabled: true }))).toEqual(['start_exploration', 'wait_for_exploration', 'steer_exploration']);
    expect(Object.keys(tools({ role: 'chat', enabled: false }))).toEqual([]);
    expect(Object.keys(tools(undefined))).toEqual([]);
  });

  it('starts from the goal of the conversation when none is given', async () => {
    const { tools, exploration } = setup();
    const result = await call(tools({ role: 'chat', enabled: true }).start_exploration, {});
    expect(exploration.start).toHaveBeenCalledWith({
      workspaceId: 'w1',
      conversationId: 'c1',
      createdBy: 'u1',
      goal: 'Find every admin panel',
      scopeAssetIds: undefined,
    });
    expect(result).toMatchObject({ taskId: 't1' });
  });

  it('prefers the goal the model passes and freezes the scope it names', async () => {
    const { tools, exploration } = setup();
    await call(tools({ role: 'chat', enabled: true }).start_exploration, {
      goal: 'Test the billing API',
      assetIds: [ASSET],
    });
    expect(exploration.start).toHaveBeenCalledWith(
      expect.objectContaining({ goal: 'Test the billing API', scopeAssetIds: [ASSET] }),
    );
  });

  it('asks for a goal when there is none', async () => {
    const { tools, exploration } = setup(null);
    const result = (await call(tools({ role: 'chat', enabled: true }).start_exploration, {})) as { error: string };
    expect(result.error).toMatch(/goal/i);
    expect(exploration.start).not.toHaveBeenCalled();
  });

  it('starts the exploration of this conversation even when a first one has ended', async () => {
    const { tools, exploration } = setup();
    await call(tools({ role: 'chat', enabled: true }).start_exploration, {});
    expect(exploration.start).toHaveBeenCalledTimes(1);
  });

  it('answers a refusal with its reason instead of throwing', async () => {
    const { tools, exploration } = setup();
    exploration.start.mockRejectedValue(new ForbiddenError('The exploration engine is not enabled for this workspace'));
    await expect(call(tools({ role: 'chat', enabled: true }).start_exploration, {})).resolves.toEqual({
      error: 'The exploration engine is not enabled for this workspace',
    });
  });
});


const overviewOf = (status: string, over: Record<string, unknown> = {}) => ({
  taskId: 't1',
  status,
  endReason: status === 'proven' ? 'The goal is proven' : null,
  goal: 'Find every admin panel',
  counts: { intents: { open: 0, claimed: 1, done: 2, failed: 0, cancelled: 0 }, facts: 3, findings: 1, hints: 0 },
  coverage: { anchoredAssets: 4, totalAssets: 10, ratio: 0.4 },
  nodes: [
    { id: 'n1', kind: 'finding', title: 'Admin panel at /admin', summary: 'No login', status: null, parents: [] },
    { id: 'n2', kind: 'fact', title: 'Route list', summary: '41 routes', status: null, parents: [] },
  ],
  truncated: false,
  ...over,
});

describe('wait_for_exploration', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('hands the outcome back to the chat once the exploration ended', async () => {
    const { tools, exploration } = setup();
    exploration.overview.mockResolvedValue(overviewOf('proven'));

    const result = await call(tools({ role: 'chat', enabled: true }).wait_for_exploration, {});

    expect(result).toMatchObject({
      status: 'proven',
      endReason: 'The goal is proven',
      findings: [{ title: 'Admin panel at /admin', summary: 'No login' }],
      coverage: { anchoredAssets: 4, totalAssets: 10 },
    });
  });

  it('keeps waiting while it runs, then says it is still running so the agent can wait again', async () => {
    const { tools, exploration } = setup();
    exploration.overview.mockResolvedValue(overviewOf('running'));

    const pending = call(tools({ role: 'chat', enabled: true }).wait_for_exploration, {});
    await jest.advanceTimersByTimeAsync(WAIT_FOR_EXPLORATION_MS + 5_000);

    await expect(pending).resolves.toMatchObject({ status: 'running', note: expect.stringContaining('again') });
    expect(exploration.overview.mock.calls.length).toBeGreaterThan(2);
  });

  it('returns as soon as the exploration ends while waiting', async () => {
    const { tools, exploration } = setup();
    exploration.overview.mockResolvedValueOnce(overviewOf('running')).mockResolvedValue(overviewOf('exhausted', { endReason: 'No direction is left' }));

    const pending = call(tools({ role: 'chat', enabled: true }).wait_for_exploration, {});
    await jest.advanceTimersByTimeAsync(POLL_MS + 10);

    await expect(pending).resolves.toMatchObject({ status: 'exhausted' });
  });

  it('stops waiting when the run is stopped', async () => {
    const { tools, exploration } = setup();
    exploration.overview.mockResolvedValue(overviewOf('running'));
    const controller = new AbortController();

    const pending = (tools({ role: 'chat', enabled: true }).wait_for_exploration.execute as (i: unknown, o: unknown) => Promise<unknown>)(
      {},
      { toolCallId: 't1', messages: [], abortSignal: controller.signal },
    );
    controller.abort();
    await jest.advanceTimersByTimeAsync(POLL_MS + 10);

    await expect(pending).resolves.toMatchObject({ status: 'running' });
  });

  it('says so when this conversation has no exploration', async () => {
    const { tools, exploration } = setup();
    exploration.taskOfConversation.mockResolvedValue(null);
    await expect(call(tools({ role: 'chat', enabled: true }).wait_for_exploration, {})).resolves.toMatchObject({
      error: expect.stringMatching(/no exploration/i),
    });
  });
});

describe('steer_exploration', () => {
  it('hands what the user just said to the planner as a hint', async () => {
    const { tools, exploration } = setup();
    const result = await call(tools({ role: 'chat', enabled: true }).steer_exploration, {
      text: 'Skip the admin area, focus on the payments API',
    });
    expect(exploration.addHint).toHaveBeenCalledWith({
      workspaceId: 'w1',
      taskId: 't1',
      title: 'The user says: Skip the admin area, focus on the payments API'.slice(0, 120),
      summary: 'Skip the admin area, focus on the payments API',
    });
    expect(result).toMatchObject({ delivered: true });
  });

  it('says so when no exploration is running to steer', async () => {
    const { tools, exploration } = setup();
    exploration.runningTaskOfConversation.mockResolvedValue(null);
    await expect(call(tools({ role: 'chat', enabled: true }).steer_exploration, { text: 'focus on login' })).resolves.toMatchObject({
      error: expect.stringMatching(/no exploration/i),
    });
    expect(exploration.addHint).not.toHaveBeenCalled();
  });
});
