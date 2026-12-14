import { AgentMode } from '@/modules/agents/enums/agent.enums';
import type { Tool } from 'ai';
import { agentFunctionsWith } from '../agents.tools.testing';
import { agentFunctionsOf } from './agent-function';
import { newPlannerSession } from '../exploration/planner-session';
import { OperatorTools } from './operator.tools';

const TASK = '11111111-1111-4111-8111-111111111111';
const INTENT = '22222222-2222-4222-8222-222222222222';

const call = (tool: Tool, input: unknown, abortSignal?: AbortSignal) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, {
    toolCallId: 't1',
    messages: [],
    abortSignal,
  });

const worker = { role: 'worker' as const, taskId: TASK, intentId: INTENT };

function setup(exploration: unknown) {
  const operatorQuestions = {
    ask: jest.fn().mockResolvedValue({ answered: true, answer: 'blue' }),
  };
  const explorationService = {
    addHint: jest.fn().mockResolvedValue({ id: 'h1' }),
    addFact: jest.fn().mockResolvedValue({ node: { id: 'f1' } }),
  };
  const tools = agentFunctionsWith(
    OperatorTools,
    { operatorQuestions, exploration: explorationService },
    { userId: 'u1', conversationId: 'c1', agentName: 'exploration-worker', mode: AgentMode.AGENT, exploration } as never,
  );
  return { tools, operatorQuestions, exploration: explorationService };
}

describe('ask_operator', () => {
  it('is offered to the planner and the workers of the engine, nobody else', () => {
    expect(Object.keys(setup(worker).tools)).toEqual(['ask_operator']);
    expect(Object.keys(setup({ role: 'planner', taskId: TASK, session: newPlannerSession(TASK, 'w1', false) }).tools)).toEqual([
      'ask_operator',
    ]);
    expect(Object.keys(setup({ role: 'chat', enabled: true }).tools)).toEqual([]);
    expect(Object.keys(setup(undefined).tools)).toEqual([]);
  });

  it('asks the owner of the conversation, for the task of the run, and waits for the answer', async () => {
    const { tools, operatorQuestions } = setup(worker);
    const controller = new AbortController();
    await call(tools.ask_operator, { question: 'Which environment is in scope?', kind: 'decision', options: ['prod', 'staging'] }, controller.signal);
    expect(operatorQuestions.ask).toHaveBeenCalledWith({
      workspaceId: 'w1',
      conversationId: 'c1',
      userId: 'u1',
      question: 'Which environment is in scope?',
      kind: 'decision',
      options: ['prod', 'staging'],
      sensitive: false,
      taskId: TASK,
      agentName: 'exploration-worker',
      abortSignal: controller.signal,
    });
  });

  it('turns a non-sensitive answer into a hint the planner reads, and returns it to the worker', async () => {
    const { tools, exploration } = setup(worker);
    const result = await call(tools.ask_operator, { question: 'Which environment is in scope?', kind: 'decision' });
    expect(result).toEqual({ answered: true, answer: 'blue', sensitive: false });
    expect(exploration.addHint).toHaveBeenCalledWith({
      workspaceId: 'w1',
      taskId: TASK,
      title: expect.stringContaining('Which environment is in scope?'),
      summary: 'blue',
    });
  });

  it.each(['otp', 'credential'] as const)('keeps a %s answer out of the graph, whatever the model says about it', async (kind) => {
    const { tools, operatorQuestions, exploration } = setup(worker);
    operatorQuestions.ask.mockResolvedValue({ answered: true, answer: 'SECRET-123' });
    const result = await call(tools.ask_operator, { question: 'The code?', kind, sensitive: false });
    expect(operatorQuestions.ask).toHaveBeenCalledWith(expect.objectContaining({ sensitive: true }));
    expect(result).toEqual({ answered: true, answer: 'SECRET-123', sensitive: true });
    expect(exploration.addHint).not.toHaveBeenCalled();
    expect(exploration.addFact).not.toHaveBeenCalled();
  });

  it('keeps a sensitive answer out of the graph also when the model marks a decision sensitive', async () => {
    const { tools, exploration, operatorQuestions } = setup(worker);
    operatorQuestions.ask.mockResolvedValue({ answered: true, answer: 'hush' });
    await call(tools.ask_operator, { question: 'Which?', kind: 'decision', sensitive: true });
    expect(exploration.addHint).not.toHaveBeenCalled();
  });

  it('answers a timeout and records that the worker is blocked', async () => {
    const { tools, operatorQuestions, exploration } = setup(worker);
    operatorQuestions.ask.mockResolvedValue({ answered: false, reason: 'timeout' });
    const result = await call(tools.ask_operator, { question: 'The code?', kind: 'otp' });
    expect(result).toEqual({ answered: false, reason: 'timeout', note: expect.stringContaining('No answer') });
    expect(exploration.addFact).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: TASK,
        intentId: INTENT,
        title: expect.stringContaining('Blocked waiting for the operator'),
      }),
    );
  });

  it('records no fact for a stop, nor for a planner that got no answer', async () => {
    const stopped = setup(worker);
    stopped.operatorQuestions.ask.mockResolvedValue({ answered: false, reason: 'aborted' });
    await call(stopped.tools.ask_operator, { question: 'The code?', kind: 'otp' });
    expect(stopped.exploration.addFact).not.toHaveBeenCalled();

    const planner = setup({ role: 'planner', taskId: TASK, session: newPlannerSession(TASK, 'w1', false) });
    planner.operatorQuestions.ask.mockResolvedValue({ answered: false, reason: 'timeout' });
    await call(planner.tools.ask_operator, { question: 'Which?', kind: 'decision' });
    expect(planner.exploration.addFact).not.toHaveBeenCalled();
  });

  it('is never held back by an approval prompt, so an unattended worker can still ask', () => {
    const entry = agentFunctionsOf(OperatorTools).find((e) => e.options.name === 'ask_operator');
    expect(entry?.options.gate).toBe('none');
    expect(entry?.options.permissions).toEqual(['agent.read']);
  });
});
