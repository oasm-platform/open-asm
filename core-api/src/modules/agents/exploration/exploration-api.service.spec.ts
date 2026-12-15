import { ConflictError, InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { ExplorationApiService } from './exploration-api.service';

const WS = 'w1';
const USER = 'u1';
const CONV = 'c1';

const task = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  workspaceId: WS,
  conversationId: CONV,
  createdBy: USER,
  status: 'running',
  endReason: null,
  goal: 'find admin panels',
  graphVersion: 3,
  scopeAssetIds: null,
  ...over,
});

const MATRIX = {
  specialists: ['recon'],
  rows: [
    {
      assetId: 'a1',
      assetName: 'example.com',
      cells: [{ specialist: 'recon', status: 'done', facts: 2, candidates: 1, findings: 0 }],
    },
  ],
  page: 1,
  total: 1,
};

function setup(owned = true, goal: string | null = 'Find every admin panel') {
  const conversations = {
    findOne: jest.fn(({ where }: { where: { id: string; workspaceId: string; createdBy: string } }) =>
      Promise.resolve(
        owned && where.id === CONV && where.workspaceId === WS && where.createdBy === USER
          ? { id: CONV, metadata: { goal } }
          : null,
      ),
    ),
  };
  const exploration = {
    taskOfConversation: jest.fn().mockResolvedValue({ taskId: 't1', workspaceId: WS, status: 'running' }),
    getTask: jest.fn().mockResolvedValue(task()),
    overview: jest.fn().mockResolvedValue({
      // The overview also carries what only the planner side needs; none of it may reach the snapshot
      counts: {
        runs: 3,
        facts: 2,
        candidates: { open: 1, confirmed: 2, ruledOut: 3 },
        findings: 1,
        hints: 4,
      },
      coverage: { anchoredAssets: 1, totalAssets: 4, ratio: 0.25 },
      openCandidates: [{ id: 'n1' }],
      nodes: [{ id: 'n2' }],
      truncated: false,
    }),
    listGraph: jest.fn().mockResolvedValue({ nodes: [], edges: [], total: 0, page: 1, limit: 100, hasNextPage: false }),
    start: jest.fn().mockResolvedValue({ taskId: 't1', goalNodeId: 'g1', scopeSize: null }),
    addHint: jest.fn().mockResolvedValue({ id: 'h1' }),
  };
  const finisher = { stopConversation: jest.fn().mockResolvedValue(true) };
  const coverage = { matrix: jest.fn().mockResolvedValue(MATRIX) };
  const todos = { resetForNewExploration: jest.fn().mockResolvedValue(2) };
  const operatorQuestions = {
    listPending: jest.fn().mockResolvedValue([{ id: 'q1', question: 'code?' }]),
    answer: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ExplorationApiService(
    conversations as never,
    exploration as never,
    finisher as never,
    operatorQuestions as never,
    coverage as never,
    todos as never,
  );
  return { service, conversations, exploration, finisher, operatorQuestions, coverage, todos };
}

describe('ExplorationApiService', () => {
  it('treats a conversation of someone else, or of another workspace, as absent for every operation', async () => {
    const { service, exploration, coverage, todos } = setup(false);
    const calls = [
      () => service.snapshot(WS, USER, CONV),
      () => service.graph(WS, USER, CONV, {}),
      () => service.coverage(WS, USER, CONV, {}),
      () => service.start(WS, USER, CONV, {}),
      () => service.stop(WS, USER, CONV),
      () => service.addHint(WS, USER, CONV, { text: 'look at staging' }),
    ];
    for (const call of calls) await expect(call()).rejects.toThrow(NotFoundError);
    expect(exploration.start).not.toHaveBeenCalled();
    expect(exploration.addHint).not.toHaveBeenCalled();
    expect(coverage.matrix).not.toHaveBeenCalled();
    expect(todos.resetForNewExploration).not.toHaveBeenCalled();
  });

  describe('snapshot', () => {
    it('shows the task with its counts and coverage, and the questions waiting for the owner', async () => {
      const { service } = setup();
      const snapshot = await service.snapshot(WS, USER, CONV);
      // No workspace flag: an exploration is always available in Agent mode
      expect(snapshot).not.toHaveProperty('enabled');
      expect(snapshot.task).toEqual({
        id: 't1',
        status: 'running',
        endReason: null,
        goal: 'find admin panels',
        scopeSize: null,
        graphVersion: 3,
        counts: { facts: 2, candidates: { open: 1, confirmed: 2, ruledOut: 3 }, findings: 1, hints: 4 },
        coverage: { anchoredAssets: 1, totalAssets: 4, ratio: 0.25 },
      });
      expect(snapshot.pendingQuestions).toEqual([{ id: 'q1', question: 'code?' }]);
    });

    it('has no budget, usage, worker limit, planner state, intents, stagnation or frontier to show', async () => {
      const { service } = setup();
      const task = (await service.snapshot(WS, USER, CONV)).task as unknown as Record<string, unknown>;
      for (const gone of [
        'budget',
        'usage',
        'maxWorkers',
        'lastPlannedVersion',
        'plannerTodos',
        'intents',
        'stagnation',
        'frontier',
      ]) {
        expect(task).not.toHaveProperty(gone);
      }
    });

    it('counts the assets of a frozen scope', async () => {
      const { service, exploration } = setup();
      exploration.getTask.mockResolvedValue(task({ scopeAssetIds: ['a1', 'a2', 'a3'] }));
      expect((await service.snapshot(WS, USER, CONV)).task?.scopeSize).toBe(3);
    });

    it('reports an ended task with its reason', async () => {
      const { service, exploration } = setup();
      exploration.getTask.mockResolvedValue(task({ status: 'exhausted', endReason: 'Nothing left to try' }));
      expect((await service.snapshot(WS, USER, CONV)).task).toMatchObject({
        status: 'exhausted',
        endReason: 'Nothing left to try',
      });
    });

    it('has no task for a conversation that never explored', async () => {
      const { service, exploration } = setup();
      exploration.taskOfConversation.mockResolvedValue(null);
      await expect(service.snapshot(WS, USER, CONV)).resolves.toEqual({
        task: null,
        pendingQuestions: [{ id: 'q1', question: 'code?' }],
      });
    });
  });

  describe('graph', () => {
    it('pages the graph of the latest task', async () => {
      const { service, exploration } = setup();
      await service.graph(WS, USER, CONV, { page: 2, limit: 50 });
      expect(exploration.listGraph).toHaveBeenCalledWith(WS, 't1', { page: 2, limit: 50 });
    });

    it('is not found when the conversation has no exploration', async () => {
      const { service, exploration } = setup();
      exploration.taskOfConversation.mockResolvedValue(null);
      await expect(service.graph(WS, USER, CONV, {})).rejects.toThrow(NotFoundError);
    });
  });

  describe('coverage', () => {
    it('reads the matrix of the latest task, one page of it', async () => {
      const { service, coverage } = setup();
      await expect(service.coverage(WS, USER, CONV, { page: 2, limit: 50 })).resolves.toEqual(MATRIX);
      expect(coverage.matrix).toHaveBeenCalledWith(WS, 't1', { page: 2, limit: 50 });
    });

    it('is not found when the conversation has no exploration', async () => {
      const { service, exploration, coverage } = setup();
      exploration.taskOfConversation.mockResolvedValue(null);
      await expect(service.coverage(WS, USER, CONV, {})).rejects.toThrow(NotFoundError);
      expect(coverage.matrix).not.toHaveBeenCalled();
    });
  });

  describe('start', () => {
    it('starts with the goal given, the owner as creator and the scope frozen', async () => {
      const { service, exploration } = setup();
      const result = await service.start(WS, USER, CONV, { goal: 'Test billing', assetIds: ['a1'] });
      expect(exploration.start).toHaveBeenCalledWith({
        workspaceId: WS,
        conversationId: CONV,
        createdBy: USER,
        goal: 'Test billing',
        scopeAssetIds: ['a1'],
      });
      expect(result).toEqual({ taskId: 't1', scopeSize: null });
    });

    it('falls back to the goal of the conversation, and wants one', async () => {
      const { service, exploration } = setup();
      await service.start(WS, USER, CONV, {});
      expect(exploration.start).toHaveBeenCalledWith(expect.objectContaining({ goal: 'Find every admin panel' }));
      const noGoal = setup(true, null);
      await expect(noGoal.service.start(WS, USER, CONV, {})).rejects.toThrow(InvalidInputError);
    });

    it('passes on the refusal of the engine (flag off, one run per conversation)', async () => {
      const { service, exploration } = setup();
      exploration.start.mockRejectedValue(new ConflictError('An exploration is already running in this conversation'));
      await expect(service.start(WS, USER, CONV, {})).rejects.toThrow(ConflictError);
    });

    it('empties the todo list of the conversation once the start succeeded', async () => {
      const { service, exploration, todos } = setup();
      await service.start(WS, USER, CONV, {});
      expect(todos.resetForNewExploration).toHaveBeenCalledWith(CONV);
      expect(exploration.start.mock.invocationCallOrder[0]).toBeLessThan(
        todos.resetForNewExploration.mock.invocationCallOrder[0],
      );
    });

    it('keeps the todo list a running exploration uses when the start is refused', async () => {
      const { service, exploration, todos } = setup();
      exploration.start.mockRejectedValue(new ConflictError('An exploration is already running in this conversation'));
      await expect(service.start(WS, USER, CONV, {})).rejects.toThrow(ConflictError);
      expect(todos.resetForNewExploration).not.toHaveBeenCalled();
    });

    it('keeps the todo list when no goal is given and none is known', async () => {
      const { service, todos } = setup(true, null);
      await expect(service.start(WS, USER, CONV, {})).rejects.toThrow(InvalidInputError);
      expect(todos.resetForNewExploration).not.toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    it('stops the running exploration', async () => {
      const { service, finisher } = setup();
      await expect(service.stop(WS, USER, CONV)).resolves.toEqual({ message: 'Exploration stopped' });
      expect(finisher.stopConversation).toHaveBeenCalledWith(CONV, 'Stopped by the user');
    });

    it('is not found when nothing runs', async () => {
      const { service, finisher } = setup();
      finisher.stopConversation.mockResolvedValue(false);
      await expect(service.stop(WS, USER, CONV)).rejects.toThrow(NotFoundError);
    });
  });

  describe('addHint', () => {
    it('adds the operator text as a hint of the latest task', async () => {
      const { service, exploration } = setup();
      await service.addHint(WS, USER, CONV, { text: 'Skip the staging hosts, they are being rebuilt.' });
      expect(exploration.addHint).toHaveBeenCalledWith({
        workspaceId: WS,
        taskId: 't1',
        title: 'Skip the staging hosts, they are being rebuilt.',
        summary: 'Skip the staging hosts, they are being rebuilt.',
      });
    });

    it('cuts the title of a long hint and keeps the text as the summary', async () => {
      const { service, exploration } = setup();
      const text = 'x'.repeat(1_500);
      await service.addHint(WS, USER, CONV, { text });
      const input = exploration.addHint.mock.calls[0][0] as { title: string; summary: string };
      expect(input.title.length).toBeLessThanOrEqual(200);
      expect(input.summary).toBe(text);
    });

    it('is not found when the conversation has no exploration', async () => {
      const { service, exploration } = setup();
      exploration.taskOfConversation.mockResolvedValue(null);
      await expect(service.addHint(WS, USER, CONV, { text: 'x' })).rejects.toThrow(NotFoundError);
    });
  });

  it('hands an operator answer to the question store, for the caller only', async () => {
    const { service, operatorQuestions } = setup();
    await expect(service.answerQuestion('q1', WS, USER, 'blue')).resolves.toEqual({ message: 'Answer sent' });
    expect(operatorQuestions.answer).toHaveBeenCalledWith('q1', WS, USER, 'blue');
  });
});
