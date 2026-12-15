import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { AgentsCompletionsService } from './agents.completions';
import { AgentApprovalMode, AgentMode } from './enums/agent.enums';
import type { TodoStatus } from './entities/agent-conversation-todo.entity';
import { RunInterruptedError } from './run-control/run-control';

jest.mock('better-auth/node', () => ({
  fromNodeHeaders: jest.fn(),
}));

interface TodoRow {
  id: string;
  conversationId: string;
  content: string;
  status: TodoStatus;
  sortOrder: number;
  updatedAt: Date;
}

const todo = (id: string, status: TodoStatus, sortOrder: number): TodoRow => ({
  id,
  conversationId: 'c1',
  content: id,
  status,
  sortOrder,
  updatedAt: new Date(),
});

/** Minimal in-memory stand-in for Repository<AgentConversationTodo> */
function createTodoRepo(initial: TodoRow[]) {
  const rows = initial;
  const matches = (row: TodoRow, where: Partial<TodoRow>) =>
    Object.entries(where).every(([k, v]) => row[k as keyof TodoRow] === v);
  return {
    rows,
    find: jest.fn(({ where }: { where: Partial<TodoRow> }) =>
      Promise.resolve(rows.filter((r) => matches(r, where))),
    ),
    save: jest.fn((v: TodoRow[]) => Promise.resolve(v)),
  };
}

function buildService(todoRepository: unknown) {
  const service = Object.create(AgentsCompletionsService.prototype) as Record<
    string,
    unknown
  >;
  const logger = new Logger('test');
  jest.spyOn(logger, 'log').mockImplementation(() => {});
  jest.spyOn(logger, 'warn').mockImplementation(() => {});
  jest.spyOn(logger, 'error').mockImplementation(() => {});
  Object.assign(service, {
    logger,
    todoRepository,
    conversationRepository: {
      findOne: jest.fn(() => Promise.resolve({ id: 'c1', summary: null })),
    },
    compaction: {
      checkAndCompactMidLoop: jest.fn(() => Promise.resolve(false)),
      pruneContextByBudget: jest.fn(() => []),
      handlePostStreamCompaction: jest.fn(() => Promise.resolve()),
    },
    getConversationHistory: jest.fn(() => Promise.resolve([])),
    mapHistoryToModelMessages: jest.fn(() => []),
    getModelContextWindow: jest.fn(() => 128_000),
    saveAssistantMessage: jest.fn(() =>
      Promise.resolve({ id: 'm2', metadata: {} }),
    ),
    buildSystemContext: jest.fn(() => Promise.resolve(['ctx'])),
    persistTurnMetadata: jest.fn(() => Promise.resolve(null)),
    settleStreamingMessage: jest.fn(() => Promise.resolve()),
    subagents: {
      subscribe: jest.fn(() => () => {}),
      subscribeScreenshots: jest.fn(() => () => {}),
      hasActive: jest.fn(() => Promise.resolve(false)),
      countUndelivered: jest.fn(() => Promise.resolve(0)),
      takeUndelivered: jest.fn(() => Promise.resolve([])),
      releaseDelivery: jest.fn(() => Promise.resolve()),
      waitForSettled: jest.fn(() => Promise.resolve('settled')),
      formatResultsMessage: jest.fn(() => 'RESULTS'),
    },
    redisService: {
      subscribe: jest.fn(() => Promise.resolve()),
      unsubscribe: jest.fn(() => Promise.resolve()),
    },
  });
  return service;
}

describe('AgentsCompletionsService.resetTodosOnError', () => {
  it('returns an empty list and does not throw while the todo repository keeps failing', async () => {
    const todoRepository = {
      find: jest.fn(() => Promise.reject(new Error('db down'))),
      save: jest.fn(),
    };
    const service = buildService(todoRepository) as unknown as {
      resetTodosOnError: (id: string) => Promise<unknown[]>;
    };

    await expect(service.resetTodosOnError('c1')).resolves.toEqual([]);

    // The reset query, then the fallback read: both failed
    expect(todoRepository.find).toHaveBeenCalledTimes(2);
    expect(todoRepository.save).not.toHaveBeenCalled();
  });

  it('resets in-progress steps to pending and returns the refreshed list', async () => {
    const todoRepository = createTodoRepo([
      todo('a', 'in_progress', 0),
      todo('b', 'completed', 1),
    ]);
    const service = buildService(todoRepository) as unknown as {
      resetTodosOnError: (id: string) => Promise<TodoRow[]>;
    };

    const list = await service.resetTodosOnError('c1');

    expect(list.map((t) => t.status)).toEqual(['pending', 'completed']);
  });
});

describe('AgentsCompletionsService run cleanup after an abort', () => {
  let todoRepository: ReturnType<typeof createTodoRepo>;
  let service: Record<string, unknown> & {
    createContinuationStream: (options: unknown) => ReadableStream;
  };
  const stepFinishedAbort = (run: AbortController, reason?: unknown) => {
    // A todo call already in flight when the stop landed marks the step
    // in_progress after stopRun's early reset
    todoRepository.rows[0].status = 'in_progress';
    run.abort(reason);
  };

  beforeEach(() => {
    todoRepository = createTodoRepo([
      todo('a', 'in_progress', 0),
      todo('b', 'pending', 1),
    ]);
    service = buildService(todoRepository) as typeof service;
  });

  let emitter: EventEmitter;

  const drain = async (abortSignal: AbortSignal) => {
    emitter = new EventEmitter();
    const stream = service.createContinuationStream({
      llmConfig: {},
      model: {},
      modelMessages: [],
      contextParts: ['ctx'],
      assistantMessageId: 'm1',
      conversationId: 'c1',
      assistantMessageMetadata: {},
      tools: undefined,
      todosEmitter: emitter,
      agentMode: AgentMode.AGENT,
      approvalMode: AgentApprovalMode.MANUAL,
      workspaceId: 'w1',
      userId: 'u1',
      abortSignal,
    });
    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      /* drain */
    }
    await new Promise((r) => setImmediate(r));
  };

  const statuses = () => todoRepository.rows.map((t) => t.status);

  it('resets an in-progress step to pending after a user stop, even though stopRun already reset it once', async () => {
    const run = new AbortController();
    service.executeStreamText = jest.fn(() => {
      stepFinishedAbort(run);
      return {
        aiStream: new ReadableStream({ start: (c) => c.close() }),
        finishPromise: Promise.resolve(),
        settle: jest.fn(() => Promise.resolve('answer')),
        getFinishReason: () => undefined,
      };
    });

    await drain(run.signal);

    expect(statuses()).toEqual(['pending', 'pending']);
  });

  it('resets an in-progress step to pending after a drain interrupted the run', async () => {
    const run = new AbortController();
    service.executeStreamText = jest.fn(() => {
      stepFinishedAbort(run, new RunInterruptedError());
      return {
        aiStream: new ReadableStream({ start: (c) => c.close() }),
        finishPromise: Promise.resolve(),
        settle: jest.fn(() => Promise.resolve('answer')),
        getFinishReason: () => undefined,
      };
    });

    await drain(run.signal);

    expect(statuses()).toEqual(['pending', 'pending']);
  });

  it('still finishes the cleanup when the post-abort reset fails', async () => {
    const run = new AbortController();
    service.executeStreamText = jest.fn(() => {
      stepFinishedAbort(run, new RunInterruptedError());
      // The database goes down together with the stop
      todoRepository.find.mockImplementation(() =>
        Promise.reject(new Error('db down')),
      );
      return {
        aiStream: new ReadableStream({ start: (c) => c.close() }),
        finishPromise: Promise.resolve(),
        settle: jest.fn(() => Promise.resolve('answer')),
        getFinishReason: () => undefined,
      };
    });

    await drain(run.signal);

    // The cleanup after the failed reset still ran
    expect(service.settleStreamingMessage).toHaveBeenCalledWith(
      'm1',
      'aborted',
      run.signal,
    );
    expect(emitter.listenerCount('todos-updated')).toBe(0);
  });

  it('leaves an in-progress step alone when the run was not aborted', async () => {
    const run = new AbortController();
    service.executeStreamText = jest.fn(() => {
      todoRepository.rows[0].status = 'in_progress';
      return {
        aiStream: new ReadableStream({ start: (c) => c.close() }),
        finishPromise: Promise.resolve(),
        settle: jest.fn(() => Promise.resolve('answer')),
        getFinishReason: () => 'stop',
      };
    });

    await drain(run.signal);

    expect(statuses()[0]).toBe('in_progress');
  });
});
