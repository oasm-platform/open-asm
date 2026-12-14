import { DEFAULT_BUDGET } from '@/modules/agent-exploration/domain/budget';
import { NotFoundError } from '@/common/errors/domain.errors';
import { SubagentStatus } from '../enums/agent.enums';
import {
  INTENT_STALE_CLAIM_MS,
  IntentWorkerDispatcher,
  MAX_INTENT_ATTEMPTS,
} from './intent-worker.dispatcher';

const task = (overrides: Record<string, unknown> = {}) => ({
  id: 't1',
  workspaceId: 'w1',
  conversationId: 'c1',
  createdBy: 'u1',
  status: 'running',
  maxWorkers: 3,
  budget: DEFAULT_BUDGET,
  ...overrides,
});

const open = (id: string, version = 1) => ({ id, title: 'T-' + id, summary: '', status: 'open', version, attempts: 0 });
const claimedIntent = (id: string) => ({ id, title: 'T-' + id, summary: '', status: 'claimed', version: 2, attempts: 1 });

const detail = (id = 'i1', over: Record<string, unknown> = {}) => ({
  id,
  title: 'Probe login',
  summary: 'Check the login form',
  status: 'claimed',
  // The worker the claim is linked to
  subagentId: 'sub-1',
  data: { expectedOutput: 'a verdict', context: 'staging', mustNot: ['no brute force'] },
  assetIds: [],
  ...over,
});

const claimed = new Set<string>();

function setup(options: { task?: Record<string, unknown>; intents?: unknown[]; claimWins?: boolean } = {}) {
  claimed.clear();
  const exploration = {
    getTask: jest.fn().mockResolvedValue(task(options.task)),
    listIntents: jest.fn((_workspaceId: string, _taskId: string, { status }: { status: string }) =>
      Promise.resolve(((options.intents ?? []) as Array<{ status: string }>).filter((i) => i.status === status)),
    ),
    getIntent: jest.fn().mockResolvedValue(detail()),
    claimIntent: jest.fn().mockImplementation(({ intentId }: { intentId: string }) =>
      Promise.resolve(options.claimWins === false ? null : { id: intentId, attempts: 1, version: 2 }),
    ),
    attachSubagent: jest.fn().mockResolvedValue(undefined),
    releaseClaim: jest.fn().mockResolvedValue(undefined),
    endIntent: jest.fn().mockResolvedValue({ changed: true }),
    addFact: jest.fn().mockResolvedValue({ node: { id: 'f1' } }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    requeueStaleIntents: jest.fn().mockResolvedValue([]),
    listClaimedIntents: jest.fn().mockResolvedValue([]),
    listRunningTasks: jest.fn().mockResolvedValue([]),
  };
  const subagents = {
    enqueueForIntent: jest.fn().mockResolvedValue({ id: 'sub-1' }),
    findByIds: jest.fn().mockResolvedValue([]),
    getOne: jest.fn(),
    cancelOne: jest.fn().mockResolvedValue(true),
  };
  const scheduler = { wake: jest.fn().mockResolvedValue(undefined) };
  const locks = {
    withLock: jest.fn((_key: string, _ttl: number, action: () => Promise<unknown>) => action()),
    // SET NX: the first caller of a key gets it
    isWithoutLock: jest.fn((key: string) => Promise.resolve(!claimed.has(key))),
    lockWithTimeOut: jest.fn((key: string) => {
      if (claimed.has(key)) return Promise.resolve(false);
      claimed.add(key);
      return Promise.resolve(true);
    }),
  };
  const dispatcher = new IntentWorkerDispatcher(exploration as never, subagents as never, scheduler as never, locks as never);
  return { dispatcher, exploration, subagents, scheduler, locks };
}

describe('IntentWorkerDispatcher', () => {
  describe('dispatching open intents', () => {
    it('claims an open intent, then enqueues a worker with the intent as its brief', async () => {
      const { dispatcher, exploration, subagents } = setup({ intents: [open('i1')] });
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(exploration.claimIntent).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'w1', taskId: 't1', intentId: 'i1', expectedVersion: 1 }),
      );
      const [ctx, input] = subagents.enqueueForIntent.mock.calls[0];
      expect(ctx).toEqual({ conversationId: 'c1', workspaceId: 'w1', userId: 'u1' });
      expect(input).toMatchObject({
        taskId: 't1',
        intentId: 'i1',
        maxSteps: DEFAULT_BUDGET.intentTurns,
        brief: {
          expectedOutput: 'a verdict',
          context: 'staging',
          mustNot: ['no brute force'],
        },
      });
      expect(input.brief.objective).toContain('Probe login');
      expect(input.brief.objective).toContain('get_intent_assets');
      expect(exploration.attachSubagent).toHaveBeenCalledWith({
        workspaceId: 'w1',
        taskId: 't1',
        intentId: 'i1',
        subagentId: 'sub-1',
      });
    });

    it('does not enqueue a worker for an intent another instance claimed first', async () => {
      const { dispatcher, subagents } = setup({ intents: [open('i1')], claimWins: false });
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(subagents.enqueueForIntent).not.toHaveBeenCalled();
    });

    it('runs at most maxWorkers workers of a task at once', async () => {
      const { dispatcher, subagents } = setup({
        intents: [claimedIntent('c1'), claimedIntent('c2'), open('i1'), open('i2'), open('i3')],
      });
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(subagents.enqueueForIntent).toHaveBeenCalledTimes(1);
    });

    it('does nothing when every worker slot is taken', async () => {
      const { dispatcher, exploration } = setup({
        intents: [claimedIntent('c1'), claimedIntent('c2'), claimedIntent('c3'), open('i1')],
      });
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(exploration.claimIntent).not.toHaveBeenCalled();
    });

    it('releases the claim when the worker cannot be enqueued, so the intent is not lost', async () => {
      const { dispatcher, exploration, subagents } = setup({ intents: [open('i1')] });
      subagents.enqueueForIntent.mockRejectedValue(new Error('No LLM connection'));
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(exploration.releaseClaim).toHaveBeenCalledWith({
        workspaceId: 'w1',
        taskId: 't1',
        intentId: 'i1',
        outcome: 'open',
      });
    });

    it('cancels the queued worker when it cannot be linked to the intent, so two never run it', async () => {
      const { dispatcher, exploration, subagents } = setup({ intents: [open('i1')] });
      exploration.attachSubagent.mockRejectedValue(new Error('conflict'));

      await dispatcher.dispatchOpenIntents('w1', 't1');

      expect(subagents.cancelOne).toHaveBeenCalledWith('c1', 'sub-1');
      expect(exploration.releaseClaim).toHaveBeenCalled();
    });

    it('fails an intent whose worker could not be enqueued after too many attempts', async () => {
      const { dispatcher, exploration, subagents } = setup({ intents: [open('i1')] });
      exploration.claimIntent.mockResolvedValue({ id: 'i1', attempts: MAX_INTENT_ATTEMPTS, version: 9 });
      subagents.enqueueForIntent.mockRejectedValue(new Error('boom'));
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(exploration.releaseClaim).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
    });

    it('does not dispatch for a task that ended', async () => {
      const { dispatcher, exploration } = setup({ task: { status: 'stopped' }, intents: [open('i1')] });
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(exploration.claimIntent).not.toHaveBeenCalled();
    });

    it('serializes the passes of a task across instances with a lease', async () => {
      const { dispatcher, locks, subagents } = setup({ intents: [open('i1')] });
      locks.withLock.mockResolvedValue(null);
      await dispatcher.dispatchOpenIntents('w1', 't1');
      expect(locks.withLock).toHaveBeenCalledWith('agents:exploration:dispatch:t1', expect.any(Number), expect.any(Function));
      expect(subagents.enqueueForIntent).not.toHaveBeenCalled();
    });
  });

  describe('when a worker ends', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      id: 'sub-1',
      status: SubagentStatus.COMPLETED,
      result: 'The login form is not injectable.',
      error: null,
      metadata: { stats: { inputTokens: 900, outputTokens: 100, steps: 6 } },
      ...over,
    });
    const ref = { workspaceId: 'w1', taskId: 't1', intentId: 'i1' };

    it('writes its result into the graph, adds its usage to the task and ends the intent as done', async () => {
      const { dispatcher, exploration } = setup();
      await dispatcher.settle(ref, row() as never);
      expect(exploration.recordUsage).toHaveBeenCalledWith('w1', 't1', { tokens: 1000, turns: 6 });
      expect(exploration.addFact).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'w1',
          taskId: 't1',
          intentId: 'i1',
          summary: 'The login form is not injectable.',
        }),
      );
      expect(exploration.endIntent).toHaveBeenCalledWith({ ...ref, status: 'done' });
    });

    it('ends the intent as failed when the worker failed', async () => {
      const { dispatcher, exploration } = setup();
      await dispatcher.settle(ref, row({ status: SubagentStatus.FAILED, result: null, error: 'timeout' }) as never);
      expect(exploration.endIntent).toHaveBeenCalledWith({ ...ref, status: 'failed' });
      expect(exploration.addFact).toHaveBeenCalledWith(
        expect.objectContaining({ summary: expect.stringContaining('timeout') }),
      );
    });

    it('ends the intent as cancelled when the worker was cancelled', async () => {
      const { dispatcher, exploration } = setup();
      await dispatcher.settle(ref, row({ status: SubagentStatus.CANCELLED, result: null }) as never);
      expect(exploration.endIntent).toHaveBeenCalledWith({ ...ref, status: 'cancelled' });
      expect(exploration.addFact).not.toHaveBeenCalled();
    });

    it('ignores a report for an intent that is no longer claimed, or served by another run', async () => {
      const { dispatcher, exploration } = setup();
      exploration.getIntent.mockResolvedValue(detail('i1', { status: 'done' }));
      await dispatcher.settle(ref, row() as never);
      exploration.getIntent.mockResolvedValue(detail('i1', { subagentId: 'sub-other' }));
      await dispatcher.settle(ref, row() as never);
      expect(exploration.endIntent).not.toHaveBeenCalled();
      expect(exploration.recordUsage).not.toHaveBeenCalled();
    });

    it('does not let a late worker end an intent that was reopened and claimed again but not linked yet', async () => {
      const { dispatcher, exploration } = setup();
      exploration.getIntent.mockResolvedValue(detail('i1', { subagentId: null }));

      await dispatcher.settle(ref, row() as never);

      expect(exploration.endIntent).not.toHaveBeenCalled();
      expect(exploration.recordUsage).not.toHaveBeenCalled();
    });

    it('counts the usage and writes the result once when settling is repeated after endIntent failed', async () => {
      const { dispatcher, exploration } = setup();
      exploration.endIntent.mockRejectedValueOnce(new Error('db blip'));

      await expect(dispatcher.settle(ref, row() as never)).rejects.toThrow('db blip');
      await dispatcher.settle(ref, row() as never);

      expect(exploration.recordUsage).toHaveBeenCalledTimes(1);
      expect(exploration.addFact).toHaveBeenCalledTimes(1);
      expect(exploration.endIntent).toHaveBeenCalledTimes(2);
    });

    it('still writes the result on the next settle when the usage could not be recorded the first time', async () => {
      const { dispatcher, exploration } = setup();
      exploration.recordUsage.mockRejectedValueOnce(new Error('db blip'));

      await expect(dispatcher.settle(ref, row() as never)).rejects.toThrow('db blip');
      await dispatcher.settle(ref, row() as never);

      expect(exploration.addFact).toHaveBeenCalledTimes(1);
      expect(exploration.endIntent).toHaveBeenCalledTimes(1);
    });

    it('still ends the intent when the fact cannot be written', async () => {
      const { dispatcher, exploration } = setup();
      exploration.addFact.mockRejectedValue(new Error('Node limit reached'));
      await dispatcher.settle(ref, row() as never);
      expect(exploration.endIntent).toHaveBeenCalledWith({ ...ref, status: 'done' });
    });

    it('treats a vanished task or intent as nothing to settle', async () => {
      const { dispatcher, exploration } = setup();
      exploration.getIntent.mockRejectedValue(new NotFoundError('Exploration not found'));
      await expect(dispatcher.settle(ref, row() as never)).resolves.toBeUndefined();
    });

    it('settles from the event of the subagent runner', async () => {
      const { dispatcher, exploration, subagents } = setup();
      subagents.getOne.mockResolvedValue(row());
      await dispatcher.onSubagentEnded({
        subagentId: 'sub-1',
        conversationId: 'c1',
        workspaceId: 'w1',
        taskId: 't1',
        intentId: 'i1',
      });
      expect(subagents.getOne).toHaveBeenCalledWith('c1', 'sub-1');
      expect(exploration.endIntent).toHaveBeenCalled();
    });
  });

  describe('sweep', () => {
    it('reopens claims nobody works on, with an attempt limit and a cutoff past the longest worker run', async () => {
      const { dispatcher, exploration } = setup();
      const before = Date.now();
      await dispatcher.sweep();
      const call = exploration.requeueStaleIntents.mock.calls[0][0] as { claimedBefore: Date; maxAttempts: number };
      expect(call.maxAttempts).toBe(MAX_INTENT_ATTEMPTS);
      expect(before - call.claimedBefore.getTime()).toBeGreaterThanOrEqual(INTENT_STALE_CLAIM_MS - 1000);
    });

    it('settles a claimed intent whose worker already finished', async () => {
      const { dispatcher, exploration, subagents } = setup();
      exploration.listClaimedIntents.mockResolvedValue([
        { taskId: 't1', workspaceId: 'w1', intentId: 'i1', subagentId: 'sub-1', claimedAt: new Date() },
      ]);
      subagents.findByIds.mockResolvedValue([
        { id: 'sub-1', status: SubagentStatus.FAILED, result: null, error: 'x', metadata: {} },
      ]);
      await dispatcher.sweep();
      expect(exploration.endIntent).toHaveBeenCalledWith({ workspaceId: 'w1', taskId: 't1', intentId: 'i1', status: 'failed' });
    });

    it('leaves a claimed intent alone while its worker still runs', async () => {
      const { dispatcher, exploration, subagents } = setup();
      exploration.listClaimedIntents.mockResolvedValue([
        { taskId: 't1', workspaceId: 'w1', intentId: 'i1', subagentId: 'sub-1', claimedAt: new Date() },
      ]);
      subagents.findByIds.mockResolvedValue([{ id: 'sub-1', status: SubagentStatus.IN_PROGRESS, metadata: {} }]);
      await dispatcher.sweep();
      expect(exploration.endIntent).not.toHaveBeenCalled();
    });

    it('releases a claim that never got a worker, once it is old enough', async () => {
      const { dispatcher, exploration } = setup();
      exploration.listClaimedIntents.mockResolvedValue([
        { taskId: 't1', workspaceId: 'w1', intentId: 'old', subagentId: null, claimedAt: new Date(Date.now() - 10 * 60_000) },
        { taskId: 't1', workspaceId: 'w1', intentId: 'fresh', subagentId: null, claimedAt: new Date() },
      ]);
      await dispatcher.sweep();
      expect(exploration.releaseClaim).toHaveBeenCalledTimes(1);
      expect(exploration.releaseClaim).toHaveBeenCalledWith(expect.objectContaining({ intentId: 'old', outcome: 'open' }));
    });

    it('dispatches the open intents of every running task, so a released one is picked up', async () => {
      const { dispatcher, exploration } = setup({ intents: [open('i1')] });
      exploration.listRunningTasks.mockResolvedValue([{ taskId: 't1', workspaceId: 'w1' }]);
      await dispatcher.sweep();
      expect(exploration.claimIntent).toHaveBeenCalled();
    });
  });

  describe('boot', () => {
    it('wakes the planner of every running task once', async () => {
      const { dispatcher, exploration, scheduler } = setup();
      exploration.listRunningTasks.mockResolvedValue([
        { taskId: 't1', workspaceId: 'w1' },
        { taskId: 't2', workspaceId: 'w2' },
      ]);
      await dispatcher.bootSweep();
      expect(scheduler.wake).toHaveBeenCalledTimes(2);
      expect(scheduler.wake).toHaveBeenCalledWith('t2', 'w2');
    });

    it('does not fail the boot when the sweep cannot read the tasks', async () => {
      const { dispatcher, exploration } = setup();
      exploration.listRunningTasks.mockRejectedValue(new Error('db down'));
      await expect(dispatcher.bootSweep()).resolves.toBeUndefined();
    });
  });

  describe('graph changes', () => {
    it('starts a dispatch pass for the task that changed', async () => {
      const { dispatcher, exploration } = setup({ intents: [open('i1')] });
      await dispatcher.onGraphChanged({ type: 'ExplorationGraphChanged', taskId: 't1', workspaceId: 'w1' });
      expect(exploration.claimIntent).toHaveBeenCalled();
    });

    it('never throws into the write that raised the event', async () => {
      const { dispatcher, exploration } = setup();
      exploration.getTask.mockRejectedValue(new Error('db down'));
      await expect(
        dispatcher.onGraphChanged({ type: 'ExplorationGraphChanged', taskId: 't1', workspaceId: 'w1' }),
      ).resolves.toBeUndefined();
    });
  });
});
