import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { HttpStatus, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AgentApprovalsController } from './agent-approvals.controller';
import { AgentExplorationController } from './agent-exploration.controller';
import { AgentHttpRequestsController } from './agent-http-requests.controller';
import { AgentCustomizationController } from './agent-customization.controller';
import { AgentMcpConfigsController } from './agent-mcp-configs.controller';
import { AgentModelsController } from './agent-models.controller';
import { AgentSettingsController } from './agent-settings.controller';
import { AgentsController } from './agents.controller';
import { RunDrainingError } from './run-control/run-control';

jest.mock('better-auth/node', () => ({
  fromNodeHeaders: jest.fn(),
}));

/** The agents routes, split by resource over these controllers. */
const AGENT_CONTROLLERS = [
  AgentsController,
  AgentApprovalsController,
  AgentModelsController,
  AgentMcpConfigsController,
  AgentSettingsController,
  AgentCustomizationController,
  AgentHttpRequestsController,
  AgentExplorationController,
];

/** The handler and the controller that declares it. */
const handlerOf = (method: string): [() => unknown, object] => {
  const owner = AGENT_CONTROLLERS.find((c) =>
    Object.prototype.hasOwnProperty.call(c.prototype, method),
  );
  if (!owner) throw new Error(`no agents controller declares ${method}`);
  return [
    (owner.prototype as unknown as Record<string, () => unknown>)[method],
    owner,
  ];
};

describe('Agents controllers workspace permission guards', () => {
  const reflector = new Reflector();

  const read: Array<[string, string]> = [
    ['getAgentModes', 'GET /modes'],
    ['getProviders', 'GET /providers'],
    ['getConnectedProviders', 'GET /providers/connected'],
    ['getProviderModels', 'GET /llm-configs/:id/models'],
    ['getConversation', 'GET /conversations/:id'],
    ['getConversationSubagents', 'GET /conversations/:id/subagents'],
    [
      'getConversationSubagent',
      'GET /conversations/:id/subagents/:subagentId',
    ],
    ['getConversations', 'GET /conversations'],
    ['getUsage', 'GET /usage'],
    ['getMessages', 'GET /conversations/:id/messages'],
    ['resumeStream', 'GET /conversations/:id/stream'],
    ['getMCPConfig', 'GET /mcp-configs'],
    ['pingMCPServer', 'GET /mcp-configs/:name/ping'],
    ['getWorkspaceMemory', 'GET /workspace-memory'],
    ['getSkills', 'GET /skills'],
    ['getAgentConfig', 'GET /config'],
    ['getAgentDefinitions', 'GET /definitions'],
    ['getHttpRequests', 'GET /http-requests'],
    ['getHttpRequest', 'GET /http-requests/:id'],
    ['getExploration', 'GET /conversations/:id/exploration'],
    ['getExplorationGraph', 'GET /conversations/:id/exploration/graph'],
    ['getExplorationCoverage', 'GET /conversations/:id/exploration/coverage'],
  ];

  const write: Array<[string, string]> = [
    ['createLLMConfig', 'POST /llm-configs'],
    ['updateLLMConfig', 'PATCH /llm-configs/:id'],
    ['deleteLLMConfig', 'DELETE /llm-configs/:id'],
    ['setPreferredLLMConfig', 'PATCH /llm-configs/:id/set-preferred'],
    ['updateConversation', 'PATCH /conversations/:id'],
    ['deleteAllConversations', 'DELETE /conversations'],
    ['deleteConversation', 'DELETE /conversations/:id'],
    ['deleteMessage', 'DELETE /conversations/:cid/messages/:mid'],
    ['upsertMCPServer', 'PUT /mcp-configs/:name'],
    ['deleteMCPServer', 'DELETE /mcp-configs/:name'],
    ['toggleMCPServer', 'PATCH /mcp-configs/:name/toggle'],
    ['deleteWorkspaceMemory', 'DELETE /workspace-memory/:id'],
    ['stopConversation', 'POST /conversations/:id/stop'],
    ['createAgentDefinition', 'POST /definitions'],
    ['updateAgentDefinition', 'PATCH /definitions/:id'],
    ['deleteAgentDefinition', 'DELETE /definitions/:id'],
    ['createSkill', 'POST /skills'],
    ['updateSkill', 'PATCH /skills/:id'],
    ['deleteSkill', 'DELETE /skills/:id'],
    ['toggleSkill', 'PATCH /skills/:id/toggle'],
    ['decideCommandApproval', 'PATCH /command-approvals/:id'],
    ['revokeCommandApproval', 'DELETE /command-approvals/:id'],
    ['upsertAgentConfig', 'PUT /config'],
    ['startExploration', 'POST /conversations/:id/exploration'],
    ['stopExploration', 'POST /conversations/:id/exploration/stop'],
    ['addExplorationHint', 'POST /conversations/:id/exploration/hints'],
    ['answerOperatorQuestion', 'PATCH /operator-questions/:id'],
  ];

  it.each(read)('%s (%s) requires agent.read', (method, _route) => {
    const required = reflector.getAllAndOverride(WorkspacePermissions, handlerOf(method));
    expect(required).toEqual(['agent.read']);
  });

  it.each(write)('%s (%s) requires agent.write', (method, _route) => {
    const required = reflector.getAllAndOverride(WorkspacePermissions, handlerOf(method));
    expect(required).toEqual(['agent.write']);
  });

  // The user no longer approves a plan: that route is gone, not just hidden
  it('has no route that decides a plan', () => {
    expect(
      AGENT_CONTROLLERS.some((c) =>
        Object.prototype.hasOwnProperty.call(c.prototype, 'decidePlanApproval'),
      ),
    ).toBe(false);
    expect(() => handlerOf('decidePlanApproval')).toThrow(
      'no agents controller declares decidePlanApproval',
    );
  });

  const execute: Array<[string, string]> = [
    ['streamMessage', 'POST /messages/stream'],
  ];

  it.each(execute)('%s (%s) requires agent.read', (method, _route) => {
    const required = reflector.getAllAndOverride(WorkspacePermissions, handlerOf(method));
    expect(required).toEqual(['agent.read']);
  });
});

describe('AgentsController.resumeStream', () => {
  function setup(getConversation: jest.Mock) {
    const createResumeStream = jest.fn();
    const controller = Object.assign(
      Object.create(AgentsController.prototype) as AgentsController,
      {
        agentsService: { getConversation },
        agentsStreamBuffer: { createResumeStream },
        activeRuns: { isActive: jest.fn() },
      },
    );
    const end = jest.fn();
    const res = { status: jest.fn(() => ({ end })) };
    return { controller, createResumeStream, res, end };
  }

  it('answers 204 for a conversation that is not saved yet', async () => {
    // A chat started on the client has no row until its first message is
    // saved; a 404 here would surface as a stream error in the chat.
    const { controller, createResumeStream, res, end } = setup(
      jest.fn().mockRejectedValue(new NotFoundException()),
    );

    await controller.resumeStream('c1', 'w1', 'u1', {}, undefined, res);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.NO_CONTENT);
    expect(end).toHaveBeenCalled();
    expect(createResumeStream).not.toHaveBeenCalled();
  });

  it('rethrows other errors from the ownership check', async () => {
    const { controller, res } = setup(
      jest.fn().mockRejectedValue(new Error('db down')),
    );

    await expect(
      controller.resumeStream('c1', 'w1', 'u1', {}, undefined, res as never),
    ).rejects.toThrow('db down');
    expect(res.status).not.toHaveBeenCalled();
  });

  describe('cursor', () => {
    const streamOf = (chunks: { id?: string; data: string }[]) =>
      new ReadableStream({
        start: (c) => {
          chunks.forEach((chunk) => c.enqueue(chunk));
          c.close();
        },
      });
    const liveRes = () => ({
      on: jest.fn(),
      off: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      writableEnded: false,
    });

    it('writes the stream id of each chunk as the SSE id', async () => {
      const { controller, createResumeStream } = setup(
        jest.fn().mockResolvedValue({}),
      );
      createResumeStream.mockResolvedValue(
        streamOf([{ id: '7-0', data: '{"n":1}' }, { data: '{"live":1}' }]),
      );
      const res = liveRes();

      await controller.resumeStream('c1', 'w1', 'u1', {}, undefined, res);

      expect((res.write.mock.calls as string[][]).map(([line]) => line)).toEqual([
        'id: 7-0\ndata: {"n":1}\n\n',
        'data: {"live":1}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    it('resumes after the starting_after query parameter', async () => {
      const { controller, createResumeStream } = setup(
        jest.fn().mockResolvedValue({}),
      );
      createResumeStream.mockResolvedValue(streamOf([]));

      await controller.resumeStream(
        'c1',
        'w1',
        'u1',
        { starting_after: '12-3' },
        undefined,
        liveRes(),
      );

      expect(createResumeStream).toHaveBeenCalledWith(
        'c1',
        expect.any(Function),
        '12-3',
      );
    });

    it('resumes after the Last-Event-ID header when there is no query parameter', async () => {
      const { controller, createResumeStream } = setup(
        jest.fn().mockResolvedValue({}),
      );
      createResumeStream.mockResolvedValue(streamOf([]));

      await controller.resumeStream('c1', 'w1', 'u1', {}, '5-1', liveRes());

      expect(createResumeStream).toHaveBeenCalledWith(
        'c1',
        expect.any(Function),
        '5-1',
      );
    });

    it('prefers the query parameter over the header', async () => {
      const { controller, createResumeStream } = setup(
        jest.fn().mockResolvedValue({}),
      );
      createResumeStream.mockResolvedValue(streamOf([]));

      await controller.resumeStream(
        'c1',
        'w1',
        'u1',
        { starting_after: '9-0' },
        '5-1',
        liveRes(),
      );

      expect(createResumeStream).toHaveBeenCalledWith(
        'c1',
        expect.any(Function),
        '9-0',
      );
    });

    it('rejects a cursor that is not a stream id before touching the buffer', async () => {
      const { controller, createResumeStream } = setup(
        jest.fn().mockResolvedValue({}),
      );

      const json = jest.fn();
      const res = { ...liveRes(), status: jest.fn(() => ({ json })) };

      await controller.resumeStream('c1', 'w1', 'u1', {}, '$ - nope', res);

      expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400 }),
      );
      expect(createResumeStream).not.toHaveBeenCalled();
    });
  });
});

describe('AgentsController.streamMessage live-only parts', () => {
  it('publishes screenshots and HTTP request pushes live, buffers the rest', async () => {
    const chunks = [
      { type: 'text-delta', delta: 'hi' },
      { type: 'data-browser-screenshot', data: {}, transient: true },
      { type: 'data-http-requests-updated', data: { requests: [] }, transient: true },
    ];
    const append = jest.fn(() => Promise.resolve('2-0'));
    const publishLive = jest.fn(() => Promise.resolve());
    const controller = Object.assign(
      Object.create(AgentsController.prototype) as AgentsController,
      {
        agentsCompletionsService: {
          streamMessage: jest.fn().mockResolvedValue({
            conversationId: 'c1',
            settled: Promise.resolve(),
            stream: new ReadableStream({
              start: (c) => {
                chunks.forEach((chunk) => c.enqueue(chunk));
                c.close();
              },
            }),
          }),
        },
        agentsStreamBuffer: {
          reset: jest.fn(() => Promise.resolve()),
          append,
          publishLive,
          finish: jest.fn(() => Promise.resolve()),
        },
        activeRuns: {
          isDraining: () => false,
          register: jest.fn(),
          clear: jest.fn(),
        },
      },
    );
    const res = {
      on: jest.fn(),
      off: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      writableEnded: false,
    };

    await controller.streamMessage({}, 'w1', 'u1', res);

    // A buffered chunk goes out with its stream id as the resume cursor; a
    // live-only one has none
    expect((res.write.mock.calls as string[][]).map(([line]) => line)).toEqual([
      'id: 2-0\ndata: {"type":"text-delta","delta":"hi"}\n\n',
      'data: {"type":"data-browser-screenshot","data":{},"transient":true}\n\n',
      'data: {"type":"data-http-requests-updated","data":{"requests":[]},"transient":true}\n\n',
      'data: [DONE]\n\n',
    ]);

    const types = (calls: unknown[][]) =>
      calls.map(([, json]) => (JSON.parse(json as string) as { type: string }).type);
    expect(types(publishLive.mock.calls)).toEqual([
      'data-browser-screenshot',
      'data-http-requests-updated',
    ]);
    expect(types(append.mock.calls)).toEqual(['text-delta']);
  });
});

describe('AgentsController.streamMessage without run control', () => {
  it('refuses the turn and stops the run it started when no lease can be taken', async () => {
    const reset = jest.fn(() => Promise.resolve());
    const finish = jest.fn(() => Promise.resolve());
    const clear = jest.fn(() => Promise.resolve());
    let runSignal: AbortSignal | undefined;
    const streamMessage = jest.fn(
      (_dto: unknown, _w: string, _u: string, signal: AbortSignal) => {
        runSignal = signal;
        return Promise.resolve({
          conversationId: 'c1',
          settled: Promise.resolve(),
          stream: new ReadableStream({ start: (c) => c.close() }),
        });
      },
    );
    const controller = Object.assign(
      Object.create(AgentsController.prototype) as AgentsController,
      {
        agentsCompletionsService: { streamMessage },
        agentsStreamBuffer: { reset, finish },
        activeRuns: {
          isDraining: () => false,
          register: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
          clear,
        },
      },
    );
    const json = jest.fn();
    const res = {
      on: jest.fn(),
      off: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      status: jest.fn(() => ({ json })),
      writableEnded: false,
    };

    await controller.streamMessage({}, 'w1', 'u1', res);

    // Nothing was streamed: the error is a plain 500, not an SSE body
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    // The buffer and lease of a run on another instance are left alone
    expect(finish).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(runSignal?.aborted).toBe(true);
  });
});

describe('AgentsController.streamMessage while the API drains', () => {
  const build = (activeRuns: object) => {
    const streamMessage = jest.fn();
    const controller = Object.assign(
      Object.create(AgentsController.prototype) as AgentsController,
      {
        agentsCompletionsService: { streamMessage },
        agentsStreamBuffer: {},
        activeRuns,
      },
    );
    const json = jest.fn();
    const res = {
      on: jest.fn(),
      off: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      status: jest.fn(() => ({ json })),
      writableEnded: false,
    };
    return { controller, streamMessage, res, json };
  };

  it('answers 503 before the turn starts, so no user message is saved for it', async () => {
    const { controller, streamMessage, res, json } = build({
      isDraining: () => true,
    });

    await controller.streamMessage({}, 'w1', 'u1', res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 503 }),
    );
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    expect(streamMessage).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it('answers 503 and stops the run when the drain began after the turn started', async () => {
    const { controller, streamMessage, res } = build({
      isDraining: () => false,
      register: jest.fn().mockRejectedValue(new RunDrainingError()),
      clear: jest.fn(),
    });
    let runSignal: AbortSignal | undefined;
    streamMessage.mockImplementation(
      (_dto: unknown, _w: string, _u: string, signal: AbortSignal) => {
        runSignal = signal;
        return Promise.resolve({
          conversationId: 'c1',
          settled: Promise.resolve(),
          stream: new ReadableStream({ start: (c) => c.close() }),
        });
      },
    );

    await controller.streamMessage({}, 'w1', 'u1', res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(runSignal?.aborted).toBe(true);
  });
});

describe('AgentsController.getConversations', () => {
  it('marks conversations whose run is live here or streams elsewhere', async () => {
    const isRunActive = jest.fn((id: string) => id === 'local');
    const isStreaming = jest.fn((id: string) =>
      Promise.resolve(id === 'remote'),
    );
    const controller = Object.assign(
      Object.create(AgentsController.prototype) as AgentsController,
      {
        agentsService: {
          getConversations: jest.fn().mockResolvedValue({
            data: [{ id: 'local' }, { id: 'remote' }, { id: 'idle' }],
            total: 3,
          }),
        },
        agentsStreamBuffer: { isStreaming },
        activeRuns: { isActive: isRunActive },
      },
    );

    const result = (await controller.getConversations({}, 'w1', 'u1')) as {
      data: { id: string; running: boolean }[];
      total: number;
    };

    expect(result.data.map((c) => [c.id, c.running])).toEqual([
      ['local', true],
      ['remote', true],
      ['idle', false],
    ]);
    expect(result.total).toBe(3);
  });
});
