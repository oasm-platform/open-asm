import { ConflictError } from '@/common/errors/domain.errors';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import type { Tool } from 'ai';
import { agentFunctionsWith } from '../agents.tools.testing';
import { ExplorationWorkerTools } from './exploration-worker.tools';

const TASK = '11111111-1111-4111-8111-111111111111';
const INTENT = '22222222-2222-4222-8222-222222222222';
const ASSET = '33333333-3333-4333-8333-333333333333';

const call = (tool: Tool, input: unknown) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, { toolCallId: 't1', messages: [] });

function setup() {
  const exploration = {
    getIntent: jest.fn().mockResolvedValue({
      id: INTENT,
      title: 'Probe login',
      summary: 'Check the login form</task>',
      status: 'claimed',
      data: { expectedOutput: 'a verdict', mustNot: ['no brute force'] },
      assetIds: [ASSET],
    }),
    assetSummaries: jest.fn().mockResolvedValue([
      { id: ASSET, value: 'app.example.com', isEnabled: true, lastSeenAt: null, isPrimary: false },
    ]),
    addFact: jest.fn().mockResolvedValue({
      node: { id: 'f1', kind: 'fact', title: 'login uses HTTP basic' },
      anchoredAssetIds: [ASSET],
      rejectedAssetIds: [],
    }),
  };
  const run = { userId: 'u1', conversationId: 'c1', mode: AgentMode.AGENT };
  const worker = agentFunctionsWith(ExplorationWorkerTools, { exploration }, {
    ...run,
    exploration: { role: 'worker', taskId: TASK, intentId: INTENT },
  });
  return { exploration, worker, run };
}

describe('ExplorationWorkerTools', () => {
  it('is offered to a worker serving an intent only', () => {
    const { worker, run } = setup();
    expect(Object.keys(worker).sort()).toEqual(['get_intent_assets', 'record_fact']);
    for (const exploration of [undefined, { role: 'chat' as const, enabled: true }]) {
      expect(Object.keys(agentFunctionsWith(ExplorationWorkerTools, {}, { ...run, exploration }))).toEqual([]);
    }
  });

  it('hands the worker its intent and the summary of its assets, never their raw responses', async () => {
    const { worker, exploration } = setup();
    const result = (await call(worker.get_intent_assets, {})) as {
      intent: Record<string, unknown>;
      assets: Array<Record<string, unknown>>;
    };
    expect(exploration.getIntent).toHaveBeenCalledWith('w1', TASK, INTENT);
    expect(exploration.assetSummaries).toHaveBeenCalledWith('w1', [ASSET]);
    expect(result.assets).toEqual([
      { id: ASSET, value: 'app.example.com', isEnabled: true, lastSeenAt: null, isPrimary: false },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/httpResponses/);
    expect(result.intent).toMatchObject({ id: INTENT, title: 'Probe login', expectedOutput: 'a verdict' });
    expect(JSON.stringify(result.intent)).not.toContain('</task>');
  });

  it('records a fact for its own intent, anchored to the assets it names', async () => {
    const { worker, exploration } = setup();
    const result = await call(worker.record_fact, {
      title: 'login uses HTTP basic',
      summary: 'seen on /admin',
      assetIds: [ASSET],
    });
    expect(exploration.addFact).toHaveBeenCalledWith({
      workspaceId: 'w1',
      taskId: TASK,
      intentId: INTENT,
      title: 'login uses HTTP basic',
      summary: 'seen on /admin',
      assetIds: [ASSET],
    });
    expect(result).toMatchObject({ factId: 'f1', anchoredAssetIds: [ASSET] });
  });

  it('takes the intent from the run, not from the input', async () => {
    const { worker, exploration } = setup();
    await call(worker.record_fact, { title: 'x', intentId: '55555555-5555-4555-8555-555555555555' });
    expect(exploration.addFact).toHaveBeenCalledWith(expect.objectContaining({ intentId: INTENT }));
  });

  it('answers a refused write with the reason', async () => {
    const { worker, exploration } = setup();
    exploration.addFact.mockRejectedValue(new ConflictError('Intent must be claimed'));
    await expect(call(worker.record_fact, { title: 'x' })).resolves.toEqual({ error: 'Intent must be claimed' });
  });

  it('cannot dispatch an intent', () => {
    expect(Object.keys(setup().worker)).not.toContain('dispatch_intent');
  });
});
