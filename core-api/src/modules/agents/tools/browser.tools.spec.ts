import { ServiceUnavailableException } from '@nestjs/common';
import { asSchema, type Tool } from 'ai';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { AgentApprovalMode, AgentMode } from '@/modules/agents/enums/agent.enums';
import {
  BROWSER_CALL_TIMEOUT_MESSAGE,
  BROWSER_NOT_DELIVERED_MESSAGE,
  BROWSER_UNSUPPORTED_MESSAGE,
  BrowserCallError,
} from '@/modules/remote-execute/remote-execute.service';

import { agentToolWith } from '../agents.tools.testing';
import { FakeRedisServer } from '../run-control/fake-redis.testing';
import {
  BROWSER_RESULT_MAX_CHARS,
  BrowserTools,
  browserSessionKey,
  mcpResultForModel,
  parsePointerPosition,
  wantsBrowser,
} from './browser.tools';
import { toolOutputKey } from './tool-output-store';
import { UPSTREAM_PROXY_REFUSAL } from './helpers';
import type { AgentFunctionBuildContext } from './types';

const navigate = {
  name: 'browser_navigate',
  description: 'Navigate to a URL',
  inputSchema: {
    type: 'object',
    properties: { url: { type: 'string' } },
    required: ['url'],
  },
};
const snapshot = {
  name: 'browser_snapshot',
  description: 'Accessibility snapshot of the page',
  inputSchema: { type: 'object', properties: {} },
};
const click = {
  name: 'browser_click',
  description: 'Click an element by ref',
  inputSchema: { type: 'object', properties: { ref: { type: 'string' } } },
};

const IMAGE = 'ghcr.io/oasm-platform/connector-obscura:0.2.9';

const textResponse = (text: string, extra: object = {}) => ({
  jsonrpc: '2.0',
  id: 'x',
  result: { content: [{ type: 'text', text }], ...extra },
});

type Execute = (args: unknown, call: unknown) => Promise<unknown>;
const run = (t: Tool, args: unknown, toolCallId = 't1') =>
  (t.execute as Execute)(args, { toolCallId, messages: [] });

function setup(
  over: {
    browser?: unknown;
    permissionKeys?: string[];
    callBrowser?: jest.Mock;
    proxies?: boolean;
    guard?: jest.Mock;
    membership?: jest.Mock;
    redis?: object;
  } = {},
) {
  const callBrowser =
    over.callBrowser ??
    jest.fn().mockResolvedValue({ response: textResponse('ok') });
  const closeBrowser = jest.fn().mockResolvedValue(true);
  const authorize = jest.fn().mockResolvedValue({ allowed: true });
  const evaluate =
    over.guard ?? jest.fn().mockResolvedValue({ action: 'default' });
  const hasEnabledProxies = jest.fn().mockResolvedValue(over.proxies ?? false);
  const redis =
    over.redis ??
    Object.assign(new FakeRedisServer().connect(), {
      setex: jest.fn().mockResolvedValue('OK'),
    });
  const getAgentBrowser = jest.fn().mockReturnValue(
    'browser' in over
      ? over.browser
      : {
          image: IMAGE,
          tools: [navigate, snapshot, click],
          readOnly: new Set(['browser_snapshot']),
        },
  );
  const agentTool = agentToolWith({
    connectorRegistry: { getAgentBrowser },
    remoteExecuteService: { callBrowser, closeBrowser },
    workspacesService: {
      getMembershipWithPermissions:
        over.membership ??
        jest
          .fn()
          .mockResolvedValue({ permissionKeys: over.permissionKeys ?? ['worker.write'] }),
    },
    redisService: redis,
    approvals: { authorize },
    guard: { evaluate },
    proxyGate: { hasEnabledProxies },
  });
  return { agentTool, callBrowser, closeBrowser, authorize, evaluate, redis };
}

const ctx = (over: Partial<AgentFunctionBuildContext> = {}): AgentFunctionBuildContext => ({
  workspaceId: 'w1',
  userId: 'u1',
  mode: AgentMode.AGENT,
  conversationId: 'c1',
  approval: { userId: 'u1', mode: AgentApprovalMode.MANUAL },
  ...over,
});

describe('browserSessionKey', () => {
  it('is b- and the sha256 of the conversation and the run', () => {
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    expect(browserSessionKey('c1')).toBe(`b-${sha('c1:main')}`);
    expect(browserSessionKey('c1', 'r1')).toBe(`b-${sha('c1:r1')}`);
    expect(browserSessionKey('c1')).toMatch(/^b-[0-9a-f]{64}$/);
  });
});

describe('wantsBrowser', () => {
  it('is true for the browser skill or the browser tools token', () => {
    expect(wantsBrowser({ skills: ['recon', 'browser'] })).toBe(true);
    expect(wantsBrowser({ tools: ['browser'] })).toBe(true);
    expect(wantsBrowser({ skills: ['recon'], tools: ['execute_remote_command'] })).toBe(false);
    expect(wantsBrowser({})).toBe(false);
  });
});

describe('mcpResultForModel', () => {
  it('returns the text blocks and never an image', () => {
    expect(
      mcpResultForModel({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            { type: 'text', text: 'a' },
            { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
            { type: 'text', text: 'b' },
          ],
        },
      }),
    ).toBe('a\nb');
  });

  it('turns isError and a JSON-RPC error into a tool error', () => {
    expect(mcpResultForModel(textResponse('no such ref e9', { isError: true }))).toEqual({
      error: 'no such ref e9',
    });
    expect(
      mcpResultForModel({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'unknown tool' } }),
    ).toEqual({ error: 'unknown tool' });
    expect(mcpResultForModel('nope')).toEqual({ error: expect.any(String) });
  });
});

describe('AgentTool.getBrowserTools', () => {
  it('offers one tool per manifest tool with its name, description and schema', async () => {
    const { agentTool } = setup();
    const tools = await agentTool.getBrowserTools(ctx());
    expect(Object.keys(tools)).toEqual(['browser_navigate', 'browser_snapshot', 'browser_click']);
    expect(tools.browser_navigate.description).toBe('Navigate to a URL');
    expect(await asSchema(tools.browser_navigate.inputSchema).jsonSchema).toEqual(navigate.inputSchema);
  });

  it('offers none without the manifest browser, outside Agent mode or without worker.write', async () => {
    expect(await setup({ browser: null }).agentTool.getBrowserTools(ctx())).toEqual({});
    expect(await setup().agentTool.getBrowserTools(ctx({ mode: AgentMode.ASK }))).toEqual({});
    expect(
      await setup({ permissionKeys: ['worker.read'] }).agentTool.getBrowserTools(ctx()),
    ).toEqual({});
    expect(await setup().agentTool.getBrowserTools(ctx({ conversationId: '' }))).toEqual({});
  });

  it('asks approval for an action with the tool name and its JSON arguments', async () => {
    const { agentTool, authorize, callBrowser } = setup();
    const tools = await agentTool.getBrowserTools(ctx());
    await run(tools.browser_click, { ref: 'e3' });
    expect(authorize).toHaveBeenCalledWith(
      'browser_click {"ref":"e3"}',
      't1',
      expect.objectContaining({ conversationId: 'c1', workspaceId: 'w1' }),
      undefined,
      expect.objectContaining({ tool: 'browser_click', readOnly: false }),
      undefined,
    );
    expect(callBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          params: { name: 'browser_click', arguments: { ref: 'e3' } },
        }),
      }),
    );
  });

  it('does not call the browser when the user rejects the action', async () => {
    const { agentTool, authorize, callBrowser } = setup();
    authorize.mockResolvedValue({ allowed: false });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_click, { ref: 'e3' })).toEqual({
      error: expect.any(String),
    });
    expect(callBrowser).not.toHaveBeenCalled();
  });

  it('lets a read-only tool pass without a prompt', async () => {
    const { agentTool, authorize } = setup();
    const tools = await agentTool.getBrowserTools(ctx());
    await run(tools.browser_snapshot, {});
    expect(authorize).toHaveBeenCalledWith(
      expect.any(String),
      't1',
      expect.anything(),
      undefined,
      expect.objectContaining({ readOnly: true }),
      undefined,
    );
  });

  it('gives a run without approval settings only the read-only tools, ungated', async () => {
    const { agentTool, authorize, callBrowser } = setup();
    const tools = await agentTool.getBrowserTools(ctx({ approval: undefined, subagentId: 'r1' }));
    expect(Object.keys(tools)).toEqual(['browser_snapshot']);
    await run(tools.browser_snapshot, {});
    expect(authorize).not.toHaveBeenCalled();
    expect(callBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: browserSessionKey('c1', 'r1'), liveView: false }),
    );
  });

  it('runs the guard on the call and refuses what it denies', async () => {
    const guard = jest.fn().mockResolvedValue({
      action: 'deny',
      message: 'Not executed: evil.com is excluded',
      policy: { decision: 'deny', source: 'scope', reason: 'x' },
    });
    const { agentTool, callBrowser } = setup({ guard });
    const tools = await agentTool.getBrowserTools(ctx());
    const result = await run(tools.browser_navigate, { url: 'https://evil.com' });
    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'browser_navigate', input: { url: 'https://evil.com' } }),
    );
    expect(result).toMatchObject({ error: 'Not executed: evil.com is excluded' });
    expect(callBrowser).not.toHaveBeenCalled();
  });

  it('refuses every browser tool while the workspace has an upstream proxy', async () => {
    const { agentTool, callBrowser } = setup({ proxies: true });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_snapshot, {})).toEqual({ error: UPSTREAM_PROXY_REFUSAL });
    expect(await run(tools.browser_navigate, { url: 'https://acme.io' })).toEqual({
      error: UPSTREAM_PROXY_REFUSAL,
    });
    expect(callBrowser).not.toHaveBeenCalled();
  });

  it("sends a tools/call to the agent's session and returns Obscura's text", async () => {
    const { agentTool, callBrowser } = setup();
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_navigate, { url: 'https://acme.io' })).toBe('ok');
    expect(callBrowser).toHaveBeenCalledWith({
      workspaceId: 'w1',
      conversationId: 'c1',
      sessionKey: browserSessionKey('c1'),
      body: {
        jsonrpc: '2.0',
        id: expect.any(String),
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'https://acme.io' } },
      },
      liveView: true,
      image: IMAGE,
      abortSignal: undefined,
    });
  });

  it("returns Obscura's error text when the tool fails", async () => {
    const callBrowser = jest
      .fn()
      .mockResolvedValue({ response: textResponse('Element e9 not found', { isError: true }) });
    const { agentTool } = setup({ callBrowser });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_click, { ref: 'e9' })).toEqual({ error: 'Element e9 not found' });
  });

  it('returns the worker refusal or the missing worker as a tool error', async () => {
    const limit = "the worker's browser limit (8) is reached; call browser_close on a browser you no longer need, or retry later";
    const callBrowser = jest
      .fn()
      .mockRejectedValueOnce(new BrowserCallError(limit))
      .mockRejectedValueOnce(new ServiceUnavailableException('No available worker for remote execution'));
    const { agentTool } = setup({ callBrowser });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_snapshot, {})).toEqual({ error: limit });
    expect(await run(tools.browser_snapshot, {})).toEqual({
      error: 'No available worker for remote execution',
    });
  });

  it("passes the worker's queue refusal to the model unchanged", async () => {
    const queued =
      'too many browser actions are queued on this browser; wait for the previous ones to finish and retry';
    const callBrowser = jest.fn().mockRejectedValue(new BrowserCallError(queued));
    const { agentTool } = setup({ callBrowser });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_click, { ref: 'e1' })).toEqual({ error: queued });
  });

  it('sends the live view to the Browser panel and never to the model', async () => {
    const callBrowser = jest.fn().mockResolvedValue({ response: textResponse('clicked'), image: 'iVBOR' });
    const { agentTool } = setup({ callBrowser });
    const emitter = new EventEmitter();
    const shots: unknown[] = [];
    emitter.on('browser-screenshot', (shot) => shots.push(shot));
    const tools = await agentTool.getBrowserTools(ctx({ emitter }));
    const result = await run(tools.browser_click, { ref: 'e3' }, 'call-9');
    expect(result).toBe('clicked');
    expect(shots).toEqual([
      {
        toolCallId: 'call-9',
        command: 'browser_click {"ref":"e3"}',
        image: 'iVBOR',
        browserSessionId: browserSessionKey('c1'),
      },
    ]);
  });
});

describe('pointer of the live view', () => {
  const called = (callBrowser: jest.Mock) =>
    callBrowser.mock.calls.map(
      ([o]: [{ body: { params: { name: string } } }]) => o.body.params.name,
    );

  /** A browser that answers the probes by tool name and shows a picture after the action */
  const browserWith = (reads: Record<string, string>) =>
    jest.fn().mockImplementation(
      ({ body, liveView }: { body: { params: { name: string } }; liveView: boolean }) =>
        Promise.resolve({
          response: textResponse(reads[body.params.name] ?? 'done'),
          image: liveView ? 'iVBOR' : undefined,
        }),
    );

  const fill = {
    name: 'browser_fill',
    description: 'Set the value of an input',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' } } },
  };
  const withFill = {
    image: IMAGE,
    tools: [navigate, snapshot, click, fill],
    readOnly: new Set(['browser_snapshot']),
  };

  const shotsOf = async (
    callBrowser: jest.Mock,
    tool: string,
    args: unknown,
  ): Promise<unknown[]> => {
    const { agentTool } = setup({ callBrowser, browser: withFill });
    const emitter = new EventEmitter();
    const shots: unknown[] = [];
    emitter.on('browser-screenshot', (shot) => shots.push(shot));
    const tools = await agentTool.getBrowserTools(ctx({ emitter }));
    await run(tools[tool], args, 'call-1');
    return shots;
  };

  const expressionsOf = (callBrowser: jest.Mock): string[] =>
    callBrowser.mock.calls.flatMap(
      ([o]: [{ body: { params: { arguments: { expression?: string } } } }]): string[] => {
        const e = o.body.params.arguments.expression;
        return e ? [e] : [];
      },
    );

  it('points at the element of a selector, measured before a click', async () => {
    const callBrowser = browserWith({ browser_evaluate: '{"x":0.25,"y":0.5}' });
    const shots = await shotsOf(callBrowser, 'browser_click', { selector: '#buy' });
    expect(called(callBrowser)).toEqual(['browser_evaluate', 'browser_click']);
    expect(shots).toEqual([expect.objectContaining({ pointer: { x: 0.25, y: 0.5, action: 'click' } })]);
  });

  it('measures a fill after the action, where the screenshot shows the element', async () => {
    const callBrowser = browserWith({ browser_evaluate: '"{\\"x\\":0.1,\\"y\\":0.2}"' });
    const shots = await shotsOf(callBrowser, 'browser_fill', { selector: '#email', value: 'a' });
    expect(called(callBrowser)).toEqual(['browser_fill', 'browser_evaluate']);
    expect(expressionsOf(callBrowser)[0]).toContain('document.querySelector("#email")');
    expect(shots).toEqual([expect.objectContaining({ pointer: { x: 0.1, y: 0.2, action: 'type' } })]);
  });

  it('reads where a click of an opaque ref landed, under a key of that call', async () => {
    const callBrowser = browserWith({ browser_evaluate: '{"x":0.4,"y":0.6}' });
    const shots = await shotsOf(callBrowser, 'browser_click', { ref: 'e3' });
    expect(called(callBrowser)).toEqual(['browser_evaluate', 'browser_click', 'browser_evaluate']);
    const [arm, read] = expressionsOf(callBrowser);
    const key = /__oasm_[0-9a-f]{32}/.exec(arm)?.[0];
    expect(key).toBeDefined();
    expect(arm).toContain("addEventListener('click'");
    expect(read).toContain(key as string);
    expect(shots).toEqual([expect.objectContaining({ pointer: { x: 0.4, y: 0.6, action: 'click' } })]);
  });

  it('gives concurrent clicks of one session keys of their own', async () => {
    const callBrowser = browserWith({});
    const { agentTool } = setup({ callBrowser, browser: withFill });
    const tools = await agentTool.getBrowserTools(ctx());
    await Promise.all([
      run(tools.browser_click, { ref: 'e1' }, 'a'),
      run(tools.browser_click, { ref: 'e2' }, 'b'),
    ]);
    const keys = expressionsOf(callBrowser)
      .filter((e) => e.includes('addEventListener'))
      .map((e) => /__oasm_[0-9a-f]{32}/.exec(e)?.[0]);
    expect(new Set(keys).size).toBe(2);
  });

  it('sends no pointer for an unfound element, a blank target, a ref typed into or a read-only tool', async () => {
    const missing = browserWith({ browser_evaluate: 'null' });
    expect(await shotsOf(missing, 'browser_click', { selector: '#gone' })).toEqual([
      expect.not.objectContaining({ pointer: expect.anything() }),
    ]);

    const blank = browserWith({});
    await shotsOf(blank, 'browser_click', { selector: '  ' });
    expect(called(blank)).toEqual(['browser_click']);

    const typed = browserWith({});
    await shotsOf(typed, 'browser_fill', { ref: 'e3', value: 'a' });
    expect(called(typed)).toEqual(['browser_fill']);

    const navigated = browserWith({});
    await shotsOf(navigated, 'browser_navigate', { url: 'https://acme.io' });
    expect(called(navigated)).toEqual(['browser_navigate']);
  });

  it('gives each lookup call a short budget of its own, and the action none', async () => {
    const callBrowser = browserWith({});
    await shotsOf(callBrowser, 'browser_click', { ref: 'e3' });
    const signals = callBrowser.mock.calls.map(
      ([o]: [{ abortSignal?: AbortSignal }]) => o.abortSignal,
    );
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBeUndefined();
    expect(signals[2]).toBeInstanceOf(AbortSignal);
  });

  it('does not send the action when the run was cancelled during a lookup', async () => {
    const controller = new AbortController();
    const callBrowser = browserWith({});
    callBrowser.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve({ response: textResponse('armed') });
    });
    const { agentTool } = setup({ callBrowser, browser: withFill });
    const tools = await agentTool.getBrowserTools(ctx());
    const result = await (tools.browser_click.execute as Execute)(
      { ref: 'e3' },
      { toolCallId: 'c1', messages: [], abortSignal: controller.signal },
    );
    expect(result).toEqual({ error: expect.stringContaining('cancelled') });
    expect(called(callBrowser)).toEqual(['browser_evaluate']);
  });

  it('does not repeat the lookups when a tool call id is retried', async () => {
    const callBrowser = browserWith({ browser_evaluate: '{"x":0.4,"y":0.6}' });
    const { agentTool } = setup({ callBrowser, browser: withFill });
    const tools = await agentTool.getBrowserTools(ctx());
    await run(tools.browser_click, { ref: 'e3' }, 'call-1');
    const first = callBrowser.mock.calls.length;
    await run(tools.browser_click, { ref: 'e3' }, 'call-1');
    expect(callBrowser).toHaveBeenCalledTimes(first);
  });

  it('still runs the action when a lookup fails, and returns its result', async () => {
    const callBrowser = jest
      .fn()
      .mockRejectedValueOnce(new Error('probe down'))
      .mockResolvedValue({ response: textResponse('clicked'), image: 'iVBOR' });
    const { agentTool } = setup({ callBrowser, browser: withFill });
    const emitter = new EventEmitter();
    const shots: unknown[] = [];
    emitter.on('browser-screenshot', (shot) => shots.push(shot));
    const tools = await agentTool.getBrowserTools(ctx({ emitter }));
    expect(await run(tools.browser_click, { selector: '#buy' })).toBe('clicked');
    expect(shots).toEqual([expect.not.objectContaining({ pointer: expect.anything() })]);
    expect(called(callBrowser)).toContain('browser_click');
  });
});

describe('parsePointerPosition', () => {
  it('reads a position as a bare or doubly encoded JSON string', () => {
    expect(parsePointerPosition('{"x":0.5,"y":0.25}')).toEqual({ x: 0.5, y: 0.25 });
    expect(parsePointerPosition('"{\\"x\\":0.5,\\"y\\":0.25}"')).toEqual({ x: 0.5, y: 0.25 });
  });

  it('refuses null, garbage and positions outside the viewport', () => {
    expect(parsePointerPosition('null')).toBeNull();
    expect(parsePointerPosition('nope')).toBeNull();
    expect(parsePointerPosition('{"x":1.4,"y":0.2}')).toBeNull();
    expect(parsePointerPosition('{"x":"1","y":0.2}')).toBeNull();
    expect(parsePointerPosition('{"x":0,"y":0}')).toBeNull();
  });
});

describe('browser tool output and retries', () => {
  it('cuts a huge reply for the model and keeps the full text for read_tool_output', async () => {
    const big = 'x'.repeat(BROWSER_RESULT_MAX_CHARS + 500);
    const callBrowser = jest.fn().mockResolvedValue({ response: textResponse(big) });
    const { agentTool, redis } = setup({ callBrowser });
    const tools = await agentTool.getBrowserTools(ctx());
    const result = (await run(tools.browser_snapshot, {})) as string;
    expect(result.startsWith('x'.repeat(BROWSER_RESULT_MAX_CHARS) + '\n[truncated: 500 more characters')).toBe(true);
    expect(result).toContain('max_chars');
    const runId = /runId ([0-9a-f-]{36})/.exec(result)?.[1];
    expect(runId).toBeDefined();
    expect((redis as { setex: jest.Mock }).setex).toHaveBeenCalledWith(
      toolOutputKey('c1', runId as string),
      3600,
      big,
    );
  });

  it('still cuts the reply when the full text cannot be kept', async () => {
    const big = 'y'.repeat(BROWSER_RESULT_MAX_CHARS * 2);
    const callBrowser = jest.fn().mockResolvedValue({ response: textResponse(big) });
    const redis = Object.assign(new FakeRedisServer().connect(), {
      setex: jest.fn().mockRejectedValue(new Error('redis down')),
    });
    const { agentTool } = setup({ callBrowser, redis });
    const tools = await agentTool.getBrowserTools(ctx());
    const result = (await run(tools.browser_snapshot, {})) as string;
    expect(result.length).toBeLessThan(BROWSER_RESULT_MAX_CHARS + 400);
    expect(result).not.toContain('runId');
  });

  it('runs an action once per tool call id: a retry gets the stored result', async () => {
    const { agentTool, callBrowser } = setup();
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_click, {}, 'call-1')).toBe('ok');
    expect(await run(tools.browser_click, {}, 'call-1')).toBe('ok');
    expect(callBrowser).toHaveBeenCalledTimes(1);
    await run(tools.browser_click, {}, 'call-2');
    expect(callBrowser).toHaveBeenCalledTimes(2);
  });

  it('runs a retried action again when no worker got the first try', async () => {
    const callBrowser = jest
      .fn()
      .mockRejectedValueOnce(new ServiceUnavailableException('No available worker for remote execution'))
      .mockRejectedValueOnce(new BrowserCallError(BROWSER_UNSUPPORTED_MESSAGE))
      .mockRejectedValueOnce(new BrowserCallError(BROWSER_NOT_DELIVERED_MESSAGE))
      .mockResolvedValue({ response: textResponse('ok') });
    const { agentTool } = setup({ callBrowser });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_click, {}, 'call-1')).toEqual({
      error: 'No available worker for remote execution',
    });
    expect(await run(tools.browser_click, {}, 'call-1')).toEqual({
      error: BROWSER_UNSUPPORTED_MESSAGE,
    });
    // A forwarded call no core instance accepted never reached the worker
    expect(await run(tools.browser_click, {}, 'call-1')).toEqual({
      error: BROWSER_NOT_DELIVERED_MESSAGE,
    });
    expect(await run(tools.browser_click, {}, 'call-1')).toBe('ok');
    expect(callBrowser).toHaveBeenCalledTimes(4);
  });

  it('keeps the result of an action a worker may have run, even a failed one', async () => {
    const callBrowser = jest
      .fn()
      .mockRejectedValue(new BrowserCallError(BROWSER_CALL_TIMEOUT_MESSAGE));
    const { agentTool } = setup({ callBrowser });
    const tools = await agentTool.getBrowserTools(ctx());
    await run(tools.browser_click, {}, 'call-1');
    expect(await run(tools.browser_click, {}, 'call-1')).toEqual({
      error: BROWSER_CALL_TIMEOUT_MESSAGE,
    });
    expect(callBrowser).toHaveBeenCalledTimes(1);
  });

  it('repeats a read whatever its tool call id', async () => {
    const { agentTool, callBrowser } = setup();
    const tools = await agentTool.getBrowserTools(ctx());
    await run(tools.browser_snapshot, {}, 'call-1');
    await run(tools.browser_snapshot, {}, 'call-1');
    expect(callBrowser).toHaveBeenCalledTimes(2);
  });

  it('still runs an action when Redis cannot check for a repeat', async () => {
    const redis = {
      cacheClient: { set: jest.fn().mockRejectedValue(new Error('redis down')) },
      setex: jest.fn(),
    };
    const { agentTool, callBrowser } = setup({ redis });
    const tools = await agentTool.getBrowserTools(ctx());
    expect(await run(tools.browser_click, {})).toBe('ok');
    expect(callBrowser).toHaveBeenCalledTimes(1);
  });

  it('offers no browser, without failing the turn, when the membership cannot be read', async () => {
    const { agentTool } = setup({ membership: jest.fn().mockRejectedValue(new Error('db down')) });
    await expect(agentTool.getBrowserTools(ctx())).resolves.toEqual({});
  });
});

describe('AgentTool.closeBrowser', () => {
  it("closes the run's session on the conversation's worker", async () => {
    const { agentTool, closeBrowser } = setup();
    await expect(agentTool.closeBrowser('w1', 'c1', 'r1')).resolves.toBe(true);
    expect(closeBrowser).toHaveBeenCalledWith(
      { conversationId: 'c1', workspaceId: 'w1' },
      browserSessionKey('c1', 'r1'),
    );
  });

  it('never throws', async () => {
    const { agentTool, closeBrowser } = setup();
    closeBrowser.mockRejectedValue(new Error('db down'));
    await expect(agentTool.closeBrowser('w1', 'c1')).resolves.toBe(false);
  });
});

describe('BrowserTools.closeOnWorker', () => {
  const build = (closeBrowser: jest.Mock) =>
    new BrowserTools({} as never, { closeBrowser } as never, {} as never);

  it("closes the main agent's session on the given worker, with no pin lookup", async () => {
    const closeBrowser = jest.fn().mockResolvedValue(true);
    await expect(build(closeBrowser).closeOnWorker('wk1', 'w1', 'c1')).resolves.toBe(true);
    expect(closeBrowser).toHaveBeenCalledWith(
      { workerId: 'wk1', workspaceId: 'w1' },
      browserSessionKey('c1'),
    );
  });

  it('never throws', async () => {
    const closeBrowser = jest.fn().mockRejectedValue(new Error('redis down'));
    await expect(build(closeBrowser).closeOnWorker('wk1', 'w1', 'c1')).resolves.toBe(false);
  });
});
