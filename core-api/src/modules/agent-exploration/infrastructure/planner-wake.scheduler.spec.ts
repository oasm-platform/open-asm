import { PLANNER_DEBOUNCE_MS, PlannerWakeScheduler } from './planner-wake.scheduler';
import type { ExplorationEventPayload } from '../application/exploration.events';

const payload = (type: ExplorationEventPayload['type'], taskId = 't1'): ExplorationEventPayload => ({
  type,
  taskId,
  workspaceId: 'w1',
});

function setup(running = true) {
  const queue = {
    add: jest.fn().mockResolvedValue(undefined),
    getDeduplicationJobId: jest.fn().mockResolvedValue(null),
    remove: jest.fn().mockResolvedValue(1),
    removeDeduplicationKey: jest.fn().mockResolvedValue(1),
  };
  const exploration = { isRunning: jest.fn().mockResolvedValue(running) };
  const scheduler = new PlannerWakeScheduler(queue as never, exploration as never);
  return { queue, exploration, scheduler };
}

describe('PlannerWakeScheduler', () => {
  it('debounces a graph change into one delayed job per task', async () => {
    const { queue, scheduler } = setup();
    await scheduler.onGraphChanged(payload('ExplorationGraphChanged'));
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'wake',
      { taskId: 't1', workspaceId: 'w1' },
      {
        delay: PLANNER_DEBOUNCE_MS,
        deduplication: { id: 'planner:t1', ttl: PLANNER_DEBOUNCE_MS, extend: true, replace: true },
      },
    );
  });

  it('wakes the planner for the first round when the task starts', async () => {
    const { queue, scheduler } = setup();
    await scheduler.onStarted(payload('ExplorationStarted'));
    expect(queue.add).toHaveBeenCalledWith('wake', { taskId: 't1', workspaceId: 'w1' }, expect.any(Object));
  });

  it('uses a three second debounce', () => {
    expect(PLANNER_DEBOUNCE_MS).toBe(3000);
  });

  it('never enqueues for a task that has ended', async () => {
    const { queue, scheduler } = setup(false);
    await scheduler.onGraphChanged(payload('ExplorationGraphChanged'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('does not let a failing queue break the write that raised the event', async () => {
    const { queue, scheduler } = setup();
    queue.add.mockRejectedValue(new Error('redis down'));
    await expect(scheduler.onGraphChanged(payload('ExplorationGraphChanged'))).resolves.toBeUndefined();
  });

  it('drops the pending wake when the task ends', async () => {
    const { queue, scheduler } = setup();
    queue.getDeduplicationJobId.mockResolvedValue('job-9');
    await scheduler.onEnded(payload('ExplorationEnded'));
    expect(queue.getDeduplicationJobId).toHaveBeenCalledWith('planner:t1');
    expect(queue.remove).toHaveBeenCalledWith('job-9');
    expect(queue.removeDeduplicationKey).toHaveBeenCalledWith('planner:t1');
  });

  it('has nothing to drop when no wake is pending', async () => {
    const { queue, scheduler } = setup();
    await scheduler.onEnded(payload('ExplorationEnded'));
    expect(queue.remove).not.toHaveBeenCalled();
  });

  it('re-enqueues after a lease miss by freeing the dedup key first', async () => {
    const { queue, scheduler } = setup();
    await scheduler.rewake('t1', 'w1');
    expect(queue.removeDeduplicationKey).toHaveBeenCalledWith('planner:t1');
    expect(queue.add).toHaveBeenCalledTimes(1);
    const freed = queue.removeDeduplicationKey.mock.invocationCallOrder[0];
    const added = queue.add.mock.invocationCallOrder[0];
    expect(freed).toBeLessThan(added);
  });

  it('waits longer before retrying when a round holds the lease, instead of polling every debounce', async () => {
    const { queue, scheduler } = setup();
    await scheduler.rewake('t1', 'w1', 20_000);
    expect(queue.add.mock.calls[0][2]).toMatchObject({ delay: 20_000 });
  });

  it('does not re-enqueue a task that ended while the round waited', async () => {
    const { queue, scheduler } = setup(false);
    await scheduler.rewake('t1', 'w1');
    expect(queue.add).not.toHaveBeenCalled();
  });
});
