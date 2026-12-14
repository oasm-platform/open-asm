import { NotFoundError } from '@/common/errors/domain.errors';
import { DEFAULT_BUDGET } from '@/modules/agent-exploration/domain/budget';
import { streamText } from 'ai';
import { newPlannerSession } from './planner-session';
import { PLANNER_MAX_STEPS, PlannerSessionRunner } from './planner-session.runner';

jest.mock('ai', () => ({
  ...jest.requireActual<Record<string, unknown>>('ai'),
  streamText: jest.fn(),
}));

const task = {
  id: 't1',
  workspaceId: 'w1',
  conversationId: 'c1',
  createdBy: 'u1',
  status: 'running',
  endReason: null,
  goal: 'find admin panels',
  graphVersion: 3,
  lastPlannedVersion: 1,
  plannerTodos: [],
  budget: DEFAULT_BUDGET,
  usage: {},
  maxWorkers: 3,
  scopeAssetIds: null,
};

function setup(conversation: unknown = { id: 'c1', projectId: 'p1' }) {
  (streamText as jest.Mock).mockReset();
  (streamText as jest.Mock).mockReturnValue({
    steps: Promise.resolve([
      { usage: { inputTokens: 300, outputTokens: 40 } },
      { usage: { inputTokens: 500, outputTokens: 60 } },
    ]),
    text: Promise.resolve('done'),
  });
  const conversations = { findOne: jest.fn().mockResolvedValue(conversation) };
  const llm = {
    resolveLLMConfigWithOverrides: jest.fn().mockResolvedValue({ model: 'gpt-test', maxOutputTokens: 2048 }),
    createLanguageModel: jest.fn().mockResolvedValue({ id: 'model' }),
  };
  const agentTool = { getPlannerTools: jest.fn().mockReturnValue({ dispatch_intent: {} }) };
  const exploration = {
    overview: jest.fn().mockResolvedValue({
      counts: { intents: { open: 0, claimed: 0, done: 0, failed: 0, cancelled: 0 }, facts: 0, findings: 0, hints: 0 },
      coverage: { anchoredAssets: 0, totalAssets: 2, ratio: 0 },
      stagnation: [],
      nodes: [],
      truncated: false,
    }),
  };
  const runner = new PlannerSessionRunner(conversations as never, llm as never, agentTool as never, exploration as never);
  return { runner, conversations, llm, agentTool, exploration };
}

describe('PlannerSessionRunner', () => {
  it('runs one streamText on the conversation model with the planner tools, and returns what it spent', async () => {
    const { runner, llm, agentTool } = setup();
    const session = newPlannerSession('t1', 'w1', false);
    const spent = await runner.run({ task: task as never, session, wrapUp: false, signal: new AbortController().signal });

    expect(spent).toEqual({ tokens: 900, turns: 2 });
    expect(llm.resolveLLMConfigWithOverrides).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1' }),
      {},
      'w1',
      'u1',
    );
    expect(agentTool.getPlannerTools).toHaveBeenCalledWith(
      { workspaceId: 'w1', userId: 'u1', conversationId: 'c1', projectId: 'p1' },
      { role: 'planner', taskId: 't1', session },
    );
    expect(streamText).toHaveBeenCalledTimes(1);
    const call = (streamText as jest.Mock).mock.calls[0][0];
    expect(call).toMatchObject({ maxOutputTokens: 2048, maxRetries: 2 });
    expect(call.tools).toEqual({ dispatch_intent: {} });
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0].content).toContain('<exploration_state>');
    expect(call.messages[0].content).toContain('find admin panels');
    expect(call.system).toContain('planner');
    expect(call.system).toContain('3');
    expect(call.system).not.toContain('wrap-up round');
    expect(PLANNER_MAX_STEPS).toBeGreaterThan(1);
  });

  it('tells the model it is the wrap-up round', async () => {
    const { runner } = setup();
    await runner.run({
      task: task as never,
      session: newPlannerSession('t1', 'w1', true),
      wrapUp: true,
      signal: new AbortController().signal,
    });
    const call = (streamText as jest.Mock).mock.calls[0][0];
    expect(call.system).toContain('wrap-up round');
    expect(call.messages[0].content).toMatch(/WRAP-UP/);
  });

  it('fails when the conversation is gone, without calling the model', async () => {
    const { runner } = setup(null);
    await expect(
      runner.run({ task: task as never, session: newPlannerSession('t1', 'w1', false), wrapUp: false, signal: new AbortController().signal }),
    ).rejects.toThrow(NotFoundError);
    expect(streamText).not.toHaveBeenCalled();
  });

  it('does not report a stopped round as finished', async () => {
    const { runner } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runner.run({ task: task as never, session: newPlannerSession('t1', 'w1', false), wrapUp: false, signal: controller.signal }),
    ).rejects.toBeDefined();
  });
});
