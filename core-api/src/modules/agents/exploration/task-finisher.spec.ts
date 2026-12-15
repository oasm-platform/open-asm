import { ConflictError } from '@/common/errors/domain.errors';
import { Logger } from '@nestjs/common';
import { SubagentStatus } from '../enums/agent.enums';
import { ExplorationTaskFinisher } from './task-finisher';

const run = (id: string, taskId?: string) => ({ id, metadata: taskId ? { taskId } : {} });

function setup(active: Array<{ id: string; metadata: object }> = [run('s1', 't1'), run('s2', 't1')]) {
  const exploration = {
    end: jest.fn().mockResolvedValue({ changed: true }),
    runningTaskOfConversation: jest.fn().mockResolvedValue({ taskId: 't1', workspaceId: 'w1' }),
  };
  const events = { emitAsync: jest.fn().mockResolvedValue([]) };
  const subagents = { find: jest.fn().mockResolvedValue(active) };
  return {
    exploration,
    events,
    subagents,
    finisher: new ExplorationTaskFinisher(exploration as never, events as never, subagents as never),
  };
}

const task = { workspaceId: 'w1', taskId: 't1', conversationId: 'c1' };

describe('ExplorationTaskFinisher', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('ends the task and stops every active run that served it', async () => {
    const { finisher, exploration, events } = setup();
    await finisher.finish(task, 'proven', 'goal proven');
    expect(exploration.end).toHaveBeenCalledWith({ workspaceId: 'w1', taskId: 't1', status: 'proven', reason: 'goal proven' });
    expect(events.emitAsync).toHaveBeenCalledWith('agents.subagent.cancel', { conversationId: 'c1', subagentId: 's1' });
    expect(events.emitAsync).toHaveBeenCalledWith('agents.subagent.cancel', { conversationId: 'c1', subagentId: 's2' });
  });

  it('looks only at the pending and running runs of the conversation', async () => {
    const { finisher, subagents } = setup();
    await finisher.finish(task, 'stopped', 'x');
    const where = (subagents.find.mock.calls[0][0] as { where: { conversationId: string; status: { value: string[] } } }).where;
    expect(where.conversationId).toBe('c1');
    expect(where.status.value).toEqual([SubagentStatus.PENDING, SubagentStatus.IN_PROGRESS]);
  });

  it('leaves alone the runs of another task and the runs outside any exploration', async () => {
    const { finisher, events } = setup([run('mine', 't1'), run('other', 't2'), run('plain')]);
    await finisher.finish(task, 'stopped', 'x');
    expect(events.emitAsync).toHaveBeenCalledTimes(1);
    expect(events.emitAsync).toHaveBeenCalledWith('agents.subagent.cancel', { conversationId: 'c1', subagentId: 'mine' });
  });

  it('stops the runs of a task that something else already ended', async () => {
    const { finisher, events } = setup();
    await finisher.stopTaskRuns('c1', 't1');
    expect(events.emitAsync).toHaveBeenCalledTimes(2);
  });

  it('does not fail when a worker cannot be stopped', async () => {
    const { finisher, events } = setup();
    events.emitAsync.mockRejectedValue(new Error('db down'));
    await expect(finisher.stopWorkers('c1', ['s1'])).resolves.toBeUndefined();
    await expect(finisher.finish(task, 'stopped', 'x')).resolves.toBeUndefined();
  });

  it('does not fail when the active runs cannot be read', async () => {
    const { finisher, subagents, exploration } = setup();
    subagents.find.mockRejectedValue(new Error('db down'));
    await expect(finisher.finish(task, 'stopped', 'x')).resolves.toBeUndefined();
    expect(exploration.end).toHaveBeenCalled();
  });

  it('stops the running task of a conversation', async () => {
    const { finisher, exploration } = setup();
    await expect(finisher.stopConversation('c1', 'Stopped by the user')).resolves.toBe(true);
    expect(exploration.end).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1', status: 'stopped' }));
  });

  it('has nothing to stop when the conversation runs no exploration, or it ended meanwhile', async () => {
    const { finisher, exploration, events } = setup();
    exploration.runningTaskOfConversation.mockResolvedValueOnce(null);
    await expect(finisher.stopConversation('c1', 'x')).resolves.toBe(false);
    exploration.end.mockRejectedValueOnce(new ConflictError('The exploration has ended'));
    await expect(finisher.stopConversation('c1', 'x')).resolves.toBe(false);
    expect(events.emitAsync).not.toHaveBeenCalled();
  });
});
