import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { Logger } from '@nestjs/common';
import type { Tool } from 'ai';
import { agentFunctionsWith } from '../agents.tools.testing';
import { agentFunctionsOf } from './agent-function';
import { OperatorTools } from './operator.tools';

const TASK = '11111111-1111-4111-8111-111111111111';
const SUBAGENT = '22222222-2222-4222-8222-222222222222';

const call = (tool: Tool, input: unknown, abortSignal?: AbortSignal) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, {
    toolCallId: 't1',
    messages: [],
    abortSignal,
  });

const worker = { role: 'worker' as const, taskId: TASK, subagentId: SUBAGENT };

function setup(exploration: unknown) {
  const operatorQuestions = {
    ask: jest.fn().mockResolvedValue({ answered: true, answer: 'blue' }),
  };
  const explorationService = {
    addHint: jest.fn().mockResolvedValue({ id: 'h1' }),
  };
  const tools = agentFunctionsWith(
    OperatorTools,
    { operatorQuestions, exploration: explorationService },
    { userId: 'u1', conversationId: 'c1', agentName: 'webapp-tester', mode: AgentMode.AGENT, exploration } as never,
  );
  return { tools, operatorQuestions, exploration: explorationService };
}

describe('ask_operator', () => {
  it('is offered to the subagent runs of an exploration, nobody else: the main agent talks to the person in the chat', () => {
    expect(Object.keys(setup(worker).tools)).toEqual(['ask_operator']);
    expect(Object.keys(setup({ role: 'chat' }).tools)).toEqual([]);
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
      agentName: 'webapp-tester',
      abortSignal: controller.signal,
    });
  });

  it('turns a non-sensitive answer into a hint the main agent reads, and returns it to the run', async () => {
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

  it.each(['otp', 'credential', 'captcha'] as const)('keeps a %s answer out of the graph, whatever the model says about it', async (kind) => {
    const { tools, operatorQuestions, exploration } = setup(worker);
    operatorQuestions.ask.mockResolvedValue({ answered: true, answer: 'SECRET-123' });
    const result = await call(tools.ask_operator, { question: 'The code?', kind, sensitive: false });
    expect(operatorQuestions.ask).toHaveBeenCalledWith(expect.objectContaining({ sensitive: true }));
    expect(result).toEqual({ answered: true, answer: 'SECRET-123', sensitive: true });
    expect(exploration.addHint).not.toHaveBeenCalled();
  });

  it('keeps a sensitive answer out of the graph also when the model marks a decision sensitive', async () => {
    const { tools, exploration, operatorQuestions } = setup(worker);
    operatorQuestions.ask.mockResolvedValue({ answered: true, answer: 'hush' });
    await call(tools.ask_operator, { question: 'Which?', kind: 'decision', sensitive: true });
    expect(exploration.addHint).not.toHaveBeenCalled();
  });

  it('still returns the answer when the hint cannot be written, and logs a warning without the answer', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { tools, exploration } = setup(worker);
    exploration.addHint.mockRejectedValue(new Error('The exploration has ended'));
    await expect(call(tools.ask_operator, { question: 'Which environment?', kind: 'decision' })).resolves.toEqual({
      answered: true,
      answer: 'blue',
      sensitive: false,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('The exploration has ended'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('blue'));
    warn.mockRestore();
  });

  it('answers a timeout or a stop with a note to carry on, and writes nothing to the graph', async () => {
    const { tools, operatorQuestions, exploration } = setup(worker);
    operatorQuestions.ask.mockResolvedValue({ answered: false, reason: 'timeout' });
    await expect(call(tools.ask_operator, { question: 'The code?', kind: 'otp' })).resolves.toEqual({
      answered: false,
      reason: 'timeout',
      note: expect.stringContaining('No answer'),
    });
    operatorQuestions.ask.mockResolvedValue({ answered: false, reason: 'aborted' });
    await call(tools.ask_operator, { question: 'The code?', kind: 'otp' });
    expect(exploration.addHint).not.toHaveBeenCalled();
    expect(exploration).not.toHaveProperty('addFact');
  });

  it('refuses a run with no one to ask (no user or conversation)', async () => {
    const operatorQuestions = { ask: jest.fn() };
    const tools = agentFunctionsWith(
      OperatorTools,
      { operatorQuestions, exploration: { addHint: jest.fn() } },
      { mode: AgentMode.AGENT, exploration: worker },
    );
    await expect(call(tools.ask_operator, { question: 'The code?', kind: 'otp' })).resolves.toMatchObject({
      error: expect.stringContaining('no one to ask'),
    });
    expect(operatorQuestions.ask).not.toHaveBeenCalled();
  });

  it('is never held back by an approval prompt, so an unattended worker can still ask', () => {
    const entry = agentFunctionsOf(OperatorTools).find((e) => e.options.name === 'ask_operator');
    expect(entry?.options.gate).toBe('none');
    expect(entry?.options.permissions).toEqual(['agent.read']);
  });
});
