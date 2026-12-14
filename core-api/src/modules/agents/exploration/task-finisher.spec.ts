import { ConflictError } from '@/common/errors/domain.errors';
import { ExplorationTaskFinisher } from './task-finisher';

function setup() {
  const exploration = {
    end: jest.fn().mockResolvedValue({ cancelledSubagentIds: ['s1', 's2'] }),
    runningTaskOfConversation: jest.fn().mockResolvedValue({ taskId: 't1', workspaceId: 'w1' }),
  };
  const events = { emitAsync: jest.fn().mockResolvedValue([]) };
  return { exploration, events, finisher: new ExplorationTaskFinisher(exploration as never, events as never) };
}

describe('ExplorationTaskFinisher', () => {
  it('ends the task and stops every worker that served a called-off intent', async () => {
    const { finisher, exploration, events } = setup();
    await finisher.finish({ workspaceId: 'w1', taskId: 't1', conversationId: 'c1' }, 'proven', 'goal proven');
    expect(exploration.end).toHaveBeenCalledWith({ workspaceId: 'w1', taskId: 't1', status: 'proven', reason: 'goal proven' });
    expect(events.emitAsync).toHaveBeenCalledWith('agents.subagent.cancel', { conversationId: 'c1', subagentId: 's1' });
    expect(events.emitAsync).toHaveBeenCalledWith('agents.subagent.cancel', { conversationId: 'c1', subagentId: 's2' });
  });

  it('does not fail when a worker cannot be stopped', async () => {
    const { finisher, events } = setup();
    events.emitAsync.mockRejectedValue(new Error('db down'));
    await expect(finisher.stopWorkers('c1', ['s1'])).resolves.toBeUndefined();
  });

  it('stops the running task of a conversation', async () => {
    const { finisher, exploration } = setup();
    await expect(finisher.stopConversation('c1', 'Stopped by the user')).resolves.toBe(true);
    expect(exploration.end).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1', status: 'stopped' }));
  });

  it('has nothing to stop when the conversation runs no exploration, or it ended meanwhile', async () => {
    const { finisher, exploration } = setup();
    exploration.runningTaskOfConversation.mockResolvedValueOnce(null);
    await expect(finisher.stopConversation('c1', 'x')).resolves.toBe(false);
    exploration.end.mockRejectedValueOnce(new ConflictError('The exploration has ended'));
    await expect(finisher.stopConversation('c1', 'x')).resolves.toBe(false);
  });
});
