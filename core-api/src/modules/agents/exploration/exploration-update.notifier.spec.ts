import { Logger } from '@nestjs/common';
import { ExplorationUpdateNotifier, UPDATE_THROTTLE_MS } from './exploration-update.notifier';

const EVENT_LISTENER_METADATA = 'EVENT_LISTENER_METADATA';

const event = (type: string) => ({ type, taskId: 't1', workspaceId: 'w1' }) as never;

function setup() {
  const exploration = {
    getTask: jest.fn().mockResolvedValue({
      id: 't1',
      workspaceId: 'w1',
      conversationId: 'c1',
      createdBy: 'u1',
      status: 'running',
      graphVersion: 7,
    }),
  };
  const redis = { publish: jest.fn().mockResolvedValue(1) };
  const eventBridge = { publishSafely: jest.fn().mockResolvedValue(undefined) };
  const notifier = new ExplorationUpdateNotifier(exploration as never, redis as never, eventBridge as never);
  return { notifier, exploration, redis, eventBridge };
}

describe('ExplorationUpdateNotifier', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('listens to the start, the graph changes and the end of a task, nothing else', () => {
    const listeners = Reflect.getMetadata(EVENT_LISTENER_METADATA, ExplorationUpdateNotifier.prototype.onChange) as Array<{
      event: string;
    }>;
    expect(listeners.map((l) => l.event).sort()).toEqual([
      'agent-exploration.ended',
      'agent-exploration.graph-changed',
      'agent-exploration.started',
    ]);
  });

  it('tells the open chat stream and the owner, with ids and status only', async () => {
    const { notifier, redis, eventBridge } = setup();
    notifier.onChange(event('ExplorationGraphChanged'));
    await jest.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    expect(redis.publish).toHaveBeenCalledWith(
      'agents:exploration:chan:c1',
      JSON.stringify({ type: 'data-exploration-updated', data: { taskId: 't1', status: 'running', graphVersion: 7 } }),
    );
    expect(eventBridge.publishSafely).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'agent.exploration.updated' }),
      expect.objectContaining({
        workspaceId: 'w1',
        actor: expect.objectContaining({ id: 'u1' }),
        resourceType: 'conversation',
        resourceId: 'c1',
      }),
    );
  });

  it('sends one update for a burst of changes', async () => {
    const { notifier, redis } = setup();
    for (let i = 0; i < 20; i += 1) notifier.onChange(event('ExplorationGraphChanged'));
    await jest.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS * 3);
    expect(redis.publish).toHaveBeenCalledTimes(1);
  });

  it('sends the end of a task at once, not after the throttle', async () => {
    const { notifier, redis } = setup();
    notifier.onChange(event('ExplorationEnded'));
    await jest.advanceTimersByTimeAsync(0);
    expect(redis.publish).toHaveBeenCalledTimes(1);
  });

  it('never fails the write that raised the event', async () => {
    const { notifier, exploration } = setup();
    exploration.getTask.mockRejectedValue(new Error('db down'));
    expect(() => notifier.onChange(event('ExplorationStarted'))).not.toThrow();
    await jest.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
  });
});
