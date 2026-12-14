import { DEFAULT_BUDGET } from '@/modules/agent-exploration/domain/budget';
import {
  ExplorationPlannerProcessor,
  PLANNER_LEASE_MISS_DELAY_MS,
  MAX_PLANNER_FAILURES,
} from './exploration-planner.processor';
import type { PlannerSession } from './planner-session';

const ids = { taskId: 't1', workspaceId: 'w1' };

const view = (overrides: Record<string, unknown> = {}) => ({
  id: 't1',
  workspaceId: 'w1',
  conversationId: 'c1',
  createdBy: 'u1',
  status: 'running',
  goal: 'find admin panels',
  graphVersion: 4,
  lastPlannedVersion: 1,
  plannerTodos: [],
  budget: DEFAULT_BUDGET,
  usage: {},
  maxWorkers: 3,
  scopeAssetIds: null,
  ...overrides,
});

const overview = (open = 0, claimed = 0) => ({
  counts: { intents: { open, claimed, done: 2, failed: 0, cancelled: 0 }, facts: 1, findings: 0, hints: 0 },
});

function setup(options: { task?: Record<string, unknown>; lock?: boolean } = {}) {
  const task = view(options.task);
  const exploration = {
    getTask: jest.fn().mockResolvedValue(task),
    overview: jest.fn().mockResolvedValue(overview()),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    markPlanned: jest.fn().mockResolvedValue(undefined),
    clearPlannerFailures: jest.fn().mockResolvedValue(undefined),
  };
  const locks = {
    withLock: jest.fn((_key: string, _ttl: number, action: () => Promise<unknown>) =>
      options.lock === false ? Promise.resolve(null) : action(),
    ),
  };
  const scheduler = { rewake: jest.fn().mockResolvedValue(undefined) };
  const finisher = { finish: jest.fn().mockResolvedValue(undefined) };
  const runner = {
    run: jest.fn(
      (input: { session: PlannerSession }): Promise<{ tokens: number; turns: number }> => {
        void input;
        return Promise.resolve({ tokens: 1_200, turns: 3 });
      },
    ),
  };
  const processor = new ExplorationPlannerProcessor(
    exploration as never,
    locks as never,
    scheduler as never,
    finisher as never,
    runner as never,
  );
  const run = () => processor.process({ data: ids } as never);
  return { processor, exploration, locks, scheduler, finisher, runner, run };
}

describe('ExplorationPlannerProcessor', () => {
  it('asks for another round and does not call the model when it loses the lease', async () => {
    const { run, runner, scheduler, exploration } = setup({ lock: false });
    await expect(run()).resolves.toBe('lease_missed');
    expect(scheduler.rewake).toHaveBeenCalledWith('t1', 'w1', PLANNER_LEASE_MISS_DELAY_MS);
    expect(runner.run).not.toHaveBeenCalled();
    expect(exploration.getTask).not.toHaveBeenCalled();
  });

  it('takes the lease of the task for a bounded time', async () => {
    const { run, locks } = setup();
    await run();
    expect(locks.withLock).toHaveBeenCalledWith('agents:exploration:planner:t1', expect.any(Number), expect.any(Function));
    expect(locks.withLock.mock.calls[0][1]).toBeGreaterThanOrEqual(60_000);
  });

  it('stays idle without a model call when nothing changed since the last round', async () => {
    const { run, runner, exploration } = setup({
      task: { graphVersion: 4, lastPlannedVersion: 4, usage: { plannerRounds: 2 } },
    });
    await expect(run()).resolves.toBe('idle');
    expect(runner.run).not.toHaveBeenCalled();
    expect(exploration.recordUsage).not.toHaveBeenCalled();
  });

  it('does not end the task while a worker wrote to the graph during the round', async () => {
    const { run, finisher, exploration } = setup();
    // The round planned from version 4; a worker moved the graph to 6 meanwhile
    exploration.getTask.mockResolvedValueOnce(view()).mockResolvedValueOnce(view({ graphVersion: 6 }));

    await expect(run()).resolves.toBe('planned');

    expect(finisher.finish).not.toHaveBeenCalled();
  });

  it('asks for another round when the bookkeeping after the model call fails', async () => {
    const { run, scheduler, exploration } = setup();
    exploration.recordUsage.mockRejectedValueOnce(new Error('db blip'));

    await expect(run()).resolves.toBe('failed_round');

    expect(scheduler.rewake).toHaveBeenCalledWith('t1', 'w1');
  });

  it('runs the first round even though no graph change came after the start', async () => {
    const { run, runner } = setup({ task: { graphVersion: 0, lastPlannedVersion: 0, usage: {} } });
    await run();
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it('leaves an ended task alone', async () => {
    const { run, runner } = setup({ task: { status: 'proven' } });
    await expect(run()).resolves.toBe('ended');
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('plans with the model, adds the usage to the task and marks the version it saw plus its own writes', async () => {
    const { run, runner, exploration } = setup();
    runner.run.mockImplementation((input) => {
      input.session.dispatched = 2;
      input.session.ownBumps = 2;
      return Promise.resolve({ tokens: 1_200, turns: 3 });
    });
    exploration.overview.mockResolvedValue(overview(2, 0));
    await expect(run()).resolves.toBe('planned');
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ wrapUp: false }));
    expect(exploration.recordUsage).toHaveBeenCalledWith('w1', 't1', { tokens: 1_200, turns: 3, plannerRounds: 1 });
    expect(exploration.markPlanned).toHaveBeenCalledWith('w1', 't1', 6);
  });

  it('ends the task as exhausted when a round dispatches nothing and nothing is open or claimed', async () => {
    const { run, finisher } = setup();
    await expect(run()).resolves.toBe('exhausted');
    expect(finisher.finish).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 't1', conversationId: 'c1' }),
      'exhausted',
      expect.any(String),
    );
  });

  it('keeps going while intents are open or a worker still holds one', async () => {
    for (const [open, claimed] of [[1, 0], [0, 1]]) {
      const { run, finisher, exploration } = setup();
      exploration.overview.mockResolvedValue(overview(open, claimed));
      await expect(run()).resolves.toBe('planned');
      expect(finisher.finish).not.toHaveBeenCalled();
    }
  });

  it('does not call a proven task exhausted', async () => {
    const { run, finisher, runner } = setup();
    runner.run.mockImplementation((input) => {
      input.session.proven = true;
      return Promise.resolve({ tokens: 10, turns: 1 });
    });
    await expect(run()).resolves.toBe('planned');
    expect(finisher.finish).not.toHaveBeenCalled();
  });

  it('runs a wrap-up round once the reserve is reached and ends the task on its budget afterwards', async () => {
    const reserve = DEFAULT_BUDGET.summaryReserveTokens;
    const { run, runner, finisher } = setup({
      task: { usage: { tokens: DEFAULT_BUDGET.taskTokens - reserve, turns: 5, plannerRounds: 2 } },
    });
    await expect(run()).resolves.toBe('budget_exhausted');
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ wrapUp: true }));
    expect(finisher.finish).toHaveBeenCalledWith(expect.anything(), 'budget_exhausted', expect.any(String));
  });

  it('ends the task on its budget without a model call when even the reserve is spent', async () => {
    const { run, runner, finisher } = setup({ task: { usage: { tokens: DEFAULT_BUDGET.taskTokens + 1 } } });
    await expect(run()).resolves.toBe('budget_exhausted');
    expect(runner.run).not.toHaveBeenCalled();
    expect(finisher.finish).toHaveBeenCalledTimes(1);
  });

  it('wraps up on the last planner round allowed', async () => {
    const { run, runner } = setup({ task: { usage: { plannerRounds: DEFAULT_BUDGET.maxPlannerRounds - 1 } } });
    await run();
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({ wrapUp: true }));
  });

  it('counts a failed round as a failure, not as a planner round, asks for a retry and keeps the version unplanned', async () => {
    const { run, runner, exploration, scheduler, finisher } = setup();
    runner.run.mockRejectedValue(new Error('provider down'));
    await expect(run()).resolves.toBe('failed_round');
    expect(exploration.recordUsage).toHaveBeenCalledWith('w1', 't1', { plannerFailures: 1 });
    expect(exploration.markPlanned).not.toHaveBeenCalled();
    expect(scheduler.rewake).toHaveBeenCalledWith('t1', 'w1');
    expect(finisher.finish).not.toHaveBeenCalled();
  });

  it('fails the task after repeated failed rounds', async () => {
    const { run, runner, finisher } = setup({ task: { usage: { plannerFailures: MAX_PLANNER_FAILURES - 1 } } });
    runner.run.mockRejectedValue(new Error('provider down'));
    await expect(run()).resolves.toBe('failed');
    expect(finisher.finish).toHaveBeenCalledWith(expect.anything(), 'failed', expect.stringContaining('provider down'));
  });

  it('forgets earlier failures after a good round', async () => {
    const { run, exploration } = setup({ task: { usage: { plannerFailures: 1 } } });
    await run();
    expect(exploration.clearPlannerFailures).toHaveBeenCalledWith('w1', 't1');
  });
});
