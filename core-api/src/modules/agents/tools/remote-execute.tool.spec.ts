import { AgentApprovalMode } from '@/modules/agents/enums/agent.enums';
import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { agentFunctionWith } from '../agents.tools.testing';
import { FakeRedisServer } from '../run-control/fake-redis.testing';
import type { AgentFunctionBuildContext } from './types';
import { toolIdempotencyKey } from './idempotency';
import { RemoteExecuteTools, browserSessionOf } from './remote-execute.tool';

/** A Redis stand-in with the idempotency record's commands, plus the legacy mocks */
const redisWith = (extra: object = {}) =>
  Object.assign(new FakeRedisServer().connect(), { setex: jest.fn() }, extra);

const SESSION = `b-${'0123456789abcdef'.repeat(2)}`;

describe('browserSessionOf', () => {
  it('reads the session a command names with -s', () => {
    expect(browserSessionOf(`browser -s ${SESSION} click @e3`, '')).toBe(
      SESSION,
    );
    expect(
      browserSessionOf(`browser --timeout 5000 -s ${SESSION} snapshot -i`, ''),
    ).toBe(SESSION);
  });

  it('reads the session browser open started from its output', () => {
    expect(
      browserSessionOf(
        'browser open https://example.com',
        `session: ${SESSION}\r\ntitle: Example`,
      ),
    ).toBe(SESSION);
  });

  it('ignores a CSS -s and anything that is not a session id', () => {
    expect(
      browserSessionOf('browser snapshot -s #main', 'session: b-123'),
    ).toBeUndefined();
    expect(browserSessionOf('curl -s https://example.com', '')).toBeUndefined();
  });
});

describe('remoteExecuteTool browser screenshots', () => {
  const run = async (command: string, stdout: string) => {
    const emitter = new EventEmitter();
    const shots: unknown[] = [];
    emitter.on('browser-screenshot', (shot) => shots.push(shot));
    const tool = agentFunctionWith(
      RemoteExecuteTools,
      'execute_remote_command',
      {
        approvals: { authorize: jest.fn().mockResolvedValue({ allowed: true }) },
        guard: { evaluate: jest.fn().mockResolvedValue({ action: 'default' }) },
        remoteExecuteService: {
          waitForResult: jest.fn().mockResolvedValue({
            stdout,
            stderr: '',
            exitCode: 0,
            timedOut: false,
            image: '/9j/4AAQ',
          }),
        },
        redisService: redisWith(),
        connectorRegistry: { getConnector: jest.fn().mockReturnValue(null) },
      },
      {
        workspaceId: 'w1',
        conversationId: 'c1',
        emitter,
        approval: { userId: 'u1', mode: AgentApprovalMode.AUTO },
      },
    );
    const result = await (
      tool.execute as (input: unknown, options: unknown) => Promise<unknown>
    )({ command }, { toolCallId: 't1' });
    return { shots, result };
  };

  it('labels the page with the session the command ran in', async () => {
    const { shots, result } = await run(
      'browser open https://example.com',
      `session: ${SESSION}\ntitle: Example`,
    );
    expect(shots).toEqual([
      {
        toolCallId: 't1',
        command: 'browser open https://example.com',
        image: '/9j/4AAQ',
        browserSessionId: SESSION,
      },
    ]);
    // The picture is for the user only
    expect(result).not.toHaveProperty('image');
  });
});

describe('remoteExecuteTool TLS interception flag', () => {
  const run = async (
    getAgentSettings: jest.Mock,
    ctx: Partial<AgentFunctionBuildContext> = {
      conversationId: 'c1',
      userId: 'u1',
    },
  ) => {
    const waitForResult = jest.fn().mockResolvedValue({
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    const tool = agentFunctionWith(
      RemoteExecuteTools,
      'execute_remote_command',
      {
        approvals: { authorize: jest.fn().mockResolvedValue({ allowed: true }) },
        guard: { evaluate: jest.fn().mockResolvedValue({ action: 'default' }) },
        remoteExecuteService: { waitForResult },
        redisService: redisWith(),
        workspacesService: { getAgentSettings },
      },
      {
        workspaceId: 'w1',
        approval: { userId: 'u1', mode: AgentApprovalMode.AUTO },
        ...ctx,
      },
    );
    const result = (await (
      tool.execute as (input: unknown, options: unknown) => Promise<unknown>
    )({ command: 'curl https://example.com' }, { toolCallId: 't1' })) as {
      exitCode: number | null;
    };
    return { result, waitForResult };
  };

  it('passes interceptTls from workspace settings', async () => {
    const getAgentSettings = jest
      .fn()
      .mockResolvedValue({ httpLogTlsIntercept: true });
    const { waitForResult } = await run(getAgentSettings);
    expect(getAgentSettings).toHaveBeenCalledWith('w1');
    expect(waitForResult.mock.calls[0][8]).toEqual({ interceptTls: true });
  });

  // Nothing would store the decrypted rows, so the command would only see
  // proxy certificates for no gain.
  it('does not intercept without a conversation to log to', async () => {
    const getAgentSettings = jest
      .fn()
      .mockResolvedValue({ httpLogTlsIntercept: true });
    const { waitForResult } = await run(getAgentSettings, {});
    expect(getAgentSettings).not.toHaveBeenCalled();
    expect(waitForResult.mock.calls[0][8]).toEqual({ interceptTls: false });
  });

  it('defaults to false when settings read fails', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { result, waitForResult } = await run(
      jest.fn().mockRejectedValue(new Error('db down')),
    );
    expect(result.exitCode).toBe(0);
    expect(waitForResult.mock.calls[0][8]).toEqual({ interceptTls: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
    warn.mockRestore();
  });

  it('tells the model that intercepted TLS details are not the target’s', () => {
    const tool = agentFunctionWith(RemoteExecuteTools, 'execute_remote_command', {});
    expect(tool.description).toContain('OASM_TLS_INTERCEPTED=1');
  });
});

describe('remoteExecuteTool browser image', () => {
  const run = async (command: string, getConnector: jest.Mock) => {
    const waitForResult = jest.fn().mockResolvedValue({
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    const tool = agentFunctionWith(
      RemoteExecuteTools,
      'execute_remote_command',
      {
        approvals: { authorize: jest.fn().mockResolvedValue({ allowed: true }) },
        guard: { evaluate: jest.fn().mockResolvedValue({ action: 'default' }) },
        remoteExecuteService: { waitForResult },
        redisService: redisWith(),
        connectorRegistry: { getConnector },
      },
      {
        workspaceId: 'w1',
        approval: { userId: 'u1', mode: AgentApprovalMode.AUTO },
      },
    );
    const result = (await (
      tool.execute as (input: unknown, options: unknown) => Promise<unknown>
    )({ command }, { toolCallId: 't1' })) as { exitCode: number | null };
    return { result, opts: waitForResult.mock.calls[0][8] as object };
  };

  it('sends the screenshot connector image with a browser command', async () => {
    const getConnector = jest
      .fn()
      .mockReturnValue({ image: 'ghcr.io/x/connector-obscura:1' });
    const { opts } = await run('browser open https://example.com', getConnector);
    expect(getConnector).toHaveBeenCalledWith('screenshot');
    expect(opts).toEqual({
      interceptTls: false,
      browserImage: 'ghcr.io/x/connector-obscura:1',
    });
  });

  it('sends the image with a bare browser command', async () => {
    const getConnector = jest.fn().mockReturnValue({ image: 'img:1' });
    const { opts } = await run('browser', getConnector);
    expect(opts).toEqual({ interceptTls: false, browserImage: 'img:1' });
  });

  it('sends no image with any other command', async () => {
    const getConnector = jest.fn().mockReturnValue({ image: 'img:1' });
    const { opts } = await run('browserx --help', getConnector);
    expect(opts).toEqual({ interceptTls: false });
  });

  // An older or unsynced manifest: the worker falls back to Chromium
  it('leaves the image unset when the connector is missing', async () => {
    const { result, opts } = await run(
      'browser open https://example.com',
      jest.fn().mockReturnValue(null),
    );
    expect(result.exitCode).toBe(0);
    expect(opts).toEqual({ interceptTls: false });
  });
});

describe('remoteExecuteTool HTTP log session', () => {
  type BeforePush = ((workerId: string) => Promise<boolean>) | undefined;

  const run = async (
    ctx: Partial<AgentFunctionBuildContext>,
    setWithExpiry = jest.fn().mockResolvedValue('OK'),
  ) => {
    let beforePush: BeforePush;
    let sessionId = '';
    let writtenBeforePush = false;
    const waitForResult = jest.fn(
      async (_cmd: string, sid: string, ...rest: unknown[]) => {
        sessionId = sid;
        beforePush = rest[5] as BeforePush;
        // What RemoteExecuteSubscribeService does once it picked the worker
        await beforePush?.('w-9');
        writtenBeforePush = setWithExpiry.mock.calls.length > 0;
        return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false };
      },
    );
    const tool = agentFunctionWith(
      RemoteExecuteTools,
      'execute_remote_command',
      {
        approvals: { authorize: jest.fn().mockResolvedValue({ allowed: true }) },
        guard: { evaluate: jest.fn().mockResolvedValue({ action: 'default' }) },
        remoteExecuteService: { waitForResult },
        redisService: redisWith({ setWithExpiry }),
      },
      {
        workspaceId: 'w1',
        approval: { userId: 'u1', mode: AgentApprovalMode.AUTO },
        ...ctx,
      },
    );
    const result = (await (
      tool.execute as (input: unknown, options: unknown) => Promise<unknown>
    )({ command: 'curl https://example.com' }, { toolCallId: 't1' })) as {
      exitCode: number | null;
    };
    return { result, beforePush, sessionId, writtenBeforePush };
  };

  it('writes the session with the picked worker before the push', async () => {
    const setWithExpiry = jest.fn().mockResolvedValue('OK');
    const { sessionId, writtenBeforePush } = await run(
      {
        conversationId: 'c1',
        userId: 'u1',
        agentName: 'recon',
        subagentId: 'sa-1',
      },
      setWithExpiry,
    );

    expect(writtenBeforePush).toBe(true);
    expect(setWithExpiry).toHaveBeenCalledWith(
      `agent:http-log:session:${sessionId}`,
      900,
      JSON.stringify({
        workspaceId: 'w1',
        conversationId: 'c1',
        createdBy: 'u1',
        toolCallId: 't1',
        subagentId: 'sa-1',
        agentName: 'recon',
        workerId: 'w-9',
      }),
    );
  });

  it('names the main agent when no definition runs the tools', async () => {
    const setWithExpiry = jest.fn().mockResolvedValue('OK');
    await run({ conversationId: 'c1', userId: 'u1' }, setWithExpiry);
    const written = JSON.parse(setWithExpiry.mock.calls[0][2] as string) as {
      agentName: string;
      subagentId: string | null;
    };
    expect(written.agentName).toBe('main');
    expect(written.subagentId).toBeNull();
  });

  it('writes no session without a conversation or a user', async () => {
    const setWithExpiry = jest.fn();
    const noConv = await run({ userId: 'u1' }, setWithExpiry);
    const noUser = await run({ conversationId: 'c1' }, setWithExpiry);
    expect(noConv.beforePush).toBeUndefined();
    expect(noUser.beforePush).toBeUndefined();
    expect(setWithExpiry).not.toHaveBeenCalled();
  });

  it('still runs the command when Redis fails', async () => {
    const { result } = await run(
      { conversationId: 'c1', userId: 'u1' },
      jest.fn().mockRejectedValue(new Error('redis down')),
    );
    expect(result.exitCode).toBe(0);
  });

  // Without a stored session nothing keeps the decrypted rows, so the push
  // must not ask the worker to intercept.
  it('reports whether the session was saved', async () => {
    const saved = await run({ conversationId: 'c1', userId: 'u1' });
    await expect(saved.beforePush?.('w-9')).resolves.toBe(true);
    const failed = await run(
      { conversationId: 'c1', userId: 'u1' },
      jest.fn().mockRejectedValue(new Error('redis down')),
    );
    await expect(failed.beforePush?.('w-9')).resolves.toBe(false);
  });
});

describe('remoteExecuteTool retried calls', () => {
  const setup = (redis = redisWith(), evaluate = jest.fn().mockResolvedValue({ action: 'default' })) => {
    const waitForResult = jest.fn().mockResolvedValue({
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    const authorize = jest.fn().mockResolvedValue({ allowed: true });
    const tool = agentFunctionWith(
      RemoteExecuteTools,
      'execute_remote_command',
      {
        approvals: { authorize },
        guard: { evaluate },
        remoteExecuteService: { waitForResult },
        redisService: redis,
      },
      {
        workspaceId: 'w1',
        conversationId: 'c1',
        userId: 'u1',
        approval: { userId: 'u1', mode: AgentApprovalMode.AUTO },
      },
    );
    const execute = (toolCallId: string, command = 'rm -rf /tmp/x') =>
      (
        tool.execute as (input: unknown, options: unknown) => Promise<{
          stdout: string;
          error?: string;
          exitCode: number | null;
        }>
      )({ command }, { toolCallId });
    return { execute, waitForResult, authorize, evaluate };
  };

  it('returns the stored result of a retried tool call id without running the command again', async () => {
    const { execute, waitForResult, authorize } = setup();

    const first = await execute('t1');
    const retry = await execute('t1');

    expect(retry).toEqual(first);
    expect(waitForResult).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it('runs a different tool call id', async () => {
    const { execute, waitForResult } = setup();

    await execute('t1');
    await execute('t2');

    expect(waitForResult).toHaveBeenCalledTimes(2);
  });

  it('refuses a retry of a call that never stored a result instead of running it twice', async () => {
    const redis = redisWith();
    await redis.cacheClient.set(
      toolIdempotencyKey('c1', 't1', JSON.stringify({ command: 'rm -rf /tmp/x' })),
      JSON.stringify({ state: 'running' }),
      'EX',
      3600,
    );
    const { execute, waitForResult } = setup(redis);

    const result = await execute('t1');

    expect(result.exitCode).toBeNull();
    expect(result.error).toMatch(/already running|interrupted/);
    expect(waitForResult).not.toHaveBeenCalled();
  });

  it('fails closed: does not run the command when Redis cannot say whether it ran', async () => {
    const redis = redisWith();
    redis.cacheClient.set = () => Promise.reject(new Error('ECONNREFUSED'));
    const { execute, waitForResult, evaluate } = setup(redis);

    const result = await execute('t1');

    expect(result.exitCode).toBeNull();
    expect(result.error).toContain('Redis unavailable');
    expect(waitForResult).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('does not keep a refusal: the same id can be retried after a denial', async () => {
    const evaluate = jest
      .fn()
      .mockResolvedValueOnce({ action: 'deny', message: 'Blocked', policy: {} })
      .mockResolvedValue({ action: 'default' });
    const { execute, waitForResult } = setup(redisWith(), evaluate);

    const denied = await execute('t1');
    const retried = await execute('t1');

    expect(denied.error).toBe('Blocked');
    expect(retried.exitCode).toBe(0);
    expect(waitForResult).toHaveBeenCalledTimes(1);
  });

  it('runs without a record when the call carries no id', async () => {
    const { execute, waitForResult } = setup();

    await execute('');
    await execute('');

    expect(waitForResult).toHaveBeenCalledTimes(2);
  });
});
