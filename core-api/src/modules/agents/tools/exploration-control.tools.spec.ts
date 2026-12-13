import { ForbiddenError } from '@/common/errors/domain.errors';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import type { Tool } from 'ai';
import { agentFunctionsWith } from '../agents.tools.testing';
import { ExplorationControlTools } from './exploration-control.tools';

const call = (tool: Tool, input: unknown) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, { toolCallId: 't1', messages: [] });

const ASSET = '33333333-3333-4333-8333-333333333333';

function setup(goal: string | null = 'Find every admin panel') {
  const exploration = {
    start: jest.fn().mockResolvedValue({ taskId: 't1', goalNodeId: 'g1', scopeSize: null }),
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
    expect(Object.keys(tools({ role: 'chat', enabled: true }))).toEqual(['start_exploration']);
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

  it('answers a refusal with its reason instead of throwing', async () => {
    const { tools, exploration } = setup();
    exploration.start.mockRejectedValue(new ForbiddenError('The exploration engine is not enabled for this workspace'));
    await expect(call(tools({ role: 'chat', enabled: true }).start_exploration, {})).resolves.toEqual({
      error: 'The exploration engine is not enabled for this workspace',
    });
  });
});
