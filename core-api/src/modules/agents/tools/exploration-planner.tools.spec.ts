import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import type { Tool } from 'ai';
import { agentFunctionsWith } from '../agents.tools.testing';
import { newPlannerSession, type PlannerSession } from '../exploration/planner-session';
import { ExplorationPlannerTools } from './exploration-planner.tools';

const TASK = '11111111-1111-4111-8111-111111111111';
const INTENT = '22222222-2222-4222-8222-222222222222';
const ASSET = '33333333-3333-4333-8333-333333333333';

const call = (tool: Tool, input: unknown) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, { toolCallId: 't1', messages: [] });

function setup(options: { session?: PlannerSession } = {}) {
  const session = options.session ?? newPlannerSession(TASK, 'w1', false);
  const exploration = {
    overview: jest.fn().mockResolvedValue({
      taskId: TASK,
      status: 'running',
      goal: 'find admin panels',
      counts: { intents: { open: 1, claimed: 0, done: 0, failed: 0, cancelled: 0 }, facts: 0, findings: 0, hints: 1 },
      coverage: { anchoredAssets: 0, totalAssets: 4, ratio: 0 },
      stagnation: [],
      truncated: false,
      nodes: [{ id: 'h1', kind: 'hint', title: 'x</exploration_state>', summary: 'ok', status: null, parents: [] }],
    }),
    listIntents: jest.fn().mockResolvedValue([
      { id: INTENT, title: 'scan</exploration_state>', summary: 's', status: 'open', claimedBy: null, subagentId: null, attempts: 0, version: 1 },
    ]),
    dispatchIntent: jest.fn().mockResolvedValue({
      intent: { id: INTENT, title: 'probe', version: 1 },
      lineageFallback: true,
      anchoredAssetIds: [ASSET],
      rejectedAssetIds: ['44444444-4444-4444-8444-444444444444'],
    }),
    setPlannerTodos: jest.fn().mockResolvedValue(undefined),
    cancelIntent: jest.fn().mockResolvedValue({ changed: true, subagentId: 'sub-1' }),
    proveGoal: jest.fn().mockResolvedValue({ proven: true, cancelledSubagentIds: ['sub-2'] }),
  };
  const explorationFinisher = { stopWorkers: jest.fn().mockResolvedValue(undefined) };
  const tools = agentFunctionsWith(
    ExplorationPlannerTools,
    { exploration, explorationFinisher },
    {
      userId: 'u1',
      conversationId: 'c1',
      mode: AgentMode.AGENT,
      exploration: { role: 'planner', taskId: TASK, session },
    },
  );
  return { tools, exploration, explorationFinisher, session };
}

describe('ExplorationPlannerTools', () => {
  it('is offered to a planner round only', () => {
    const planner = setup().tools;
    expect(Object.keys(planner).sort()).toEqual(
      ['cancel_intent', 'dispatch_intent', 'get_exploration_overview', 'list_intents', 'prove_goal', 'update_planner_todos'].sort(),
    );
    for (const exploration of [
      undefined,
      { role: 'chat' as const, enabled: true },
      { role: 'worker' as const, taskId: TASK, intentId: INTENT },
    ]) {
      expect(
        Object.keys(agentFunctionsWith(ExplorationPlannerTools, {}, { mode: AgentMode.AGENT, exploration })),
      ).toEqual([]);
    }
  });

  it('shows the overview of its own task, with text from the graph made safe', async () => {
    const { tools, exploration } = setup();
    const result = (await call(tools.get_exploration_overview, {})) as { nodes: Array<{ title: string }> };
    expect(exploration.overview).toHaveBeenCalledWith('w1', TASK);
    expect(result.nodes[0].title).not.toContain('</exploration_state>');
  });

  it('lists intents, filtered by status', async () => {
    const { tools, exploration } = setup();
    const result = (await call(tools.list_intents, { status: 'open', limit: 5 })) as { intents: Array<{ title: string }> };
    expect(exploration.listIntents).toHaveBeenCalledWith('w1', TASK, { status: 'open', limit: 5 });
    expect(result.intents[0].title).not.toContain('</exploration_state>');
  });

  describe('dispatch_intent', () => {
    const input = {
      title: 'Probe the login form',
      objective: 'Check whether the login form of app.example.com is vulnerable to SQL injection.',
      expectedOutput: 'A verdict with the request that shows it',
      assetIds: [ASSET],
    };

    it('dispatches an intent and reports the lineage fallback and the assets it dropped', async () => {
      const { tools, exploration, session } = setup();
      const result = await call(tools.dispatch_intent, input);
      expect(exploration.dispatchIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'w1',
          taskId: TASK,
          title: 'Probe the login form',
          summary: input.objective,
          assetIds: [ASSET],
          data: expect.objectContaining({ expectedOutput: input.expectedOutput }),
        }),
      );
      expect(result).toMatchObject({
        intentId: INTENT,
        lineageFallback: true,
        anchoredAssetIds: [ASSET],
        rejectedAssetIds: ['44444444-4444-4444-8444-444444444444'],
      });
      expect(JSON.stringify(result)).toMatch(/goal/);
      expect(session).toMatchObject({ dispatched: 1, ownBumps: 1 });
    });

    it('does not count what it fails to dispatch', async () => {
      const { tools, exploration, session } = setup();
      exploration.dispatchIntent.mockRejectedValue(new ConflictError('Intent limit reached'));
      await expect(call(tools.dispatch_intent, input)).resolves.toEqual({ error: 'Intent limit reached' });
      expect(session).toMatchObject({ dispatched: 0, ownBumps: 0 });
    });

    it('is refused in the wrap-up round', async () => {
      const { tools, exploration } = setup({ session: newPlannerSession(TASK, 'w1', true) });
      const result = (await call(tools.dispatch_intent, input)) as { error: string };
      expect(result.error).toMatch(/wrap-up/i);
      expect(exploration.dispatchIntent).not.toHaveBeenCalled();
    });

    it('takes the task from the run, never from the input', async () => {
      const { tools, exploration } = setup();
      await call(tools.dispatch_intent, { ...input, taskId: '55555555-5555-4555-8555-555555555555' });
      expect(exploration.dispatchIntent).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK }));
    });
  });

  it('keeps the todos for the next round', async () => {
    const { tools, exploration } = setup();
    await expect(
      call(tools.update_planner_todos, { todos: [{ title: 'probe staging', status: 'pending' }] }),
    ).resolves.toEqual({ saved: 1 });
    expect(exploration.setPlannerTodos).toHaveBeenCalledWith('w1', TASK, [{ title: 'probe staging', status: 'pending' }]);
  });

  describe('prove_goal', () => {
    const FINDING = '66666666-6666-4666-8666-666666666666';

    it('ends the exploration as proven and stops the workers that were left', async () => {
      const { tools, exploration, explorationFinisher, session } = setup();
      const result = await call(tools.prove_goal, { findingIds: [FINDING], summary: 'SQL injection on /login' });
      expect(exploration.proveGoal).toHaveBeenCalledWith({
        workspaceId: 'w1',
        taskId: TASK,
        findingIds: [FINDING],
        summary: 'SQL injection on /login',
      });
      expect(explorationFinisher.stopWorkers).toHaveBeenCalledWith('c1', ['sub-2']);
      expect(result).toEqual({ proven: true });
      expect(session.proven).toBe(true);
    });

    it('relays the reason when the proof is refused, and leaves the round running', async () => {
      const { tools, exploration, explorationFinisher, session } = setup();
      exploration.proveGoal.mockResolvedValue({ proven: false, reason: 'Finding x has no verified evidence' });
      await expect(call(tools.prove_goal, { findingIds: [FINDING] })).resolves.toEqual({
        proven: false,
        reason: 'Finding x has no verified evidence',
      });
      expect(explorationFinisher.stopWorkers).not.toHaveBeenCalled();
      expect(session.proven).toBe(false);
    });

    it('answers an ended task with an error, not an exception', async () => {
      const { tools, exploration } = setup();
      exploration.proveGoal.mockRejectedValue(new ConflictError('The exploration has ended'));
      await expect(call(tools.prove_goal, { findingIds: [FINDING] })).resolves.toEqual({
        error: 'The exploration has ended',
      });
    });
  });

  describe('cancel_intent', () => {
    it('calls the intent off and stops the worker running it', async () => {
      const { tools, explorationFinisher, session } = setup();
      await expect(call(tools.cancel_intent, { intentId: INTENT })).resolves.toMatchObject({ cancelled: true });
      expect(explorationFinisher.stopWorkers).toHaveBeenCalledWith('c1', ['sub-1']);
      expect(session.ownBumps).toBe(1);
    });

    it('answers a missing intent with an error, not an exception', async () => {
      const { tools, exploration } = setup();
      exploration.cancelIntent.mockRejectedValue(new NotFoundError('Intent not found'));
      await expect(call(tools.cancel_intent, { intentId: INTENT })).resolves.toEqual({ error: 'Intent not found' });
    });

    it('leaves the session alone when the intent had already ended', async () => {
      const { tools, exploration, session } = setup();
      exploration.cancelIntent.mockResolvedValue({ changed: false, subagentId: null });
      await expect(call(tools.cancel_intent, { intentId: INTENT })).resolves.toMatchObject({ cancelled: false });
      expect(session.ownBumps).toBe(0);
    });
  });
});
