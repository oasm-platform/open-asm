import {
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
} from '@/common/errors/domain.errors';
import type {
  ApiKeyAuthenticator,
  ApiKeyPrincipal,
} from '@/common/interfaces/api-key-principal.interface';
import { MCP_FIXED_READ_SET, type AgentTool } from '@/modules/agents/agents.tools';
import type { McpCaller } from '@/modules/agents/tools/types';
import type { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HttpException, Logger } from '@nestjs/common';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { tool } from 'ai';
import { z } from 'zod';
import { McpService } from './mcp.service';

jest.mock('@/common/utils/permission-keys.util', () => ({
  ...jest.requireActual<object>('@/common/utils/permission-keys.util'),
  effectivePermissions: jest.fn(
    (ownerKeys: string[], scopes: string[]) =>
      scopes.filter((scope) => ownerKeys.includes(scope)),
  ),
}));

const principal: ApiKeyPrincipal = {
  apiKeyId: 'key-1',
  publicId: 'pub1',
  name: 'ci',
  workspaceId: 'workspace-1',
  memberId: 'member-1',
  userId: 'user-1',
  scopes: ['asset.read', 'vulnerability.read'],
};

interface Harness {
  service: McpService;
  agentTool: { getMcpTools: jest.Mock };
  workspacesService: { getMembershipWithPermissions: jest.Mock };
  authenticator: jest.Mocked<ApiKeyAuthenticator>;
}

function harness(): Harness {
  const agentTool = { getMcpTools: jest.fn().mockReturnValue({}) };
  const workspacesService = {
    getMembershipWithPermissions: jest.fn().mockResolvedValue({
      membership: { id: 'member-1' },
      permissionKeys: ['asset.read', 'target.read'],
    }),
  };
  const authenticator: jest.Mocked<ApiKeyAuthenticator> = {
    authenticate: jest.fn(),
    isActive: jest.fn().mockResolvedValue(true),
    touchLastUsed: jest.fn(),
  };
  const service = new McpService(
    agentTool as unknown as AgentTool,
    workspacesService as unknown as WorkspacesService,
    authenticator,
  );
  return { service, agentTool, workspacesService, authenticator };
}

/** Just enough of a response for SSEServerTransport.start(). */
function sseResponse(): NodeResponse {
  return {
    writeHead: jest.fn(),
    write: jest.fn(),
    on: jest.fn(),
    end: jest.fn(),
  } as unknown as NodeResponse;
}

function jsonResponse() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}

interface SessionView {
  apiKeyId: string;
  memberId: string;
  workspaceId: string;
  lastSeenAt: number;
  createdAt: number;
  transport: {
    sessionId: string;
    handlePostMessage: jest.Mock;
    close: () => Promise<void>;
    onerror?: (error: Error) => void;
  };
  server: { close: () => Promise<void> };
}

const sessionsOf = (service: McpService) =>
  (service as unknown as { sessions: Map<string, SessionView> }).sessions;

/** Opens one session and returns it, with closing and posting spied on. */
async function openSessionFor(
  service: McpService,
  caller: ApiKeyPrincipal = principal,
  workspaceId = 'workspace-1',
  res: NodeResponse = sseResponse(),
): Promise<SessionView> {
  const before = new Set(sessionsOf(service).keys());
  await service.handleSSEConnection(workspaceId, caller, {} as NodeRequest, res);
  const session = [...sessionsOf(service).entries()].find(
    ([id]) => !before.has(id),
  )?.[1];
  if (!session) throw new Error('The connection did not create a session');
  session.transport.handlePostMessage = jest.fn().mockResolvedValue(undefined);
  jest.spyOn(session.transport, 'close');
  jest.spyOn(session.server, 'close');
  return session;
}

const openSession = (service: McpService) => openSessionFor(service);

const keyOf = (n: number): ApiKeyPrincipal => ({
  ...principal,
  apiKeyId: `key-${n}`,
  memberId: `member-${n}`,
});

const idsOf = (service: McpService) => [...sessionsOf(service).keys()];

const messageRequest = (sessionId: string) =>
  ({ query: { sessionId }, body: { jsonrpc: '2.0' } }) as unknown as NodeRequest;

/** Lets the fire-and-forget closes of evicted sessions settle. */
const settle = () => jest.advanceTimersByTimeAsync(0);

describe('McpService', () => {
  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('publishes AI SDK input schemas and rejects invalid tool arguments', async () => {
    const execute = jest.fn(({ target }: { target: string }) =>
      Promise.resolve({ target }),
    );
    const { service, agentTool } = harness();
    agentTool.getMcpTools.mockReturnValue({
      scan_target: tool({
        description: 'Scan one target',
        inputSchema: z.object({ target: z.string() }),
        execute,
      }),
    });
    const server = (
      service as unknown as {
        createMcpServer(
          workspaceId: string,
          apiKey: ApiKeyPrincipal,
        ): McpServer;
      }
    ).createMcpServer('workspace-1', principal);
    const client = new Client({ name: 'mcp-service-test', version: '1.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();
      const registeredTool = tools.find(({ name }) => name === 'scan_target');

      expect(registeredTool?.inputSchema).toMatchObject({
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
      });

      const invalidResult = await client.callTool({
        name: 'scan_target',
        arguments: { target: 42 },
      });

      expect(invalidResult).toMatchObject({
        isError: true,
        content: [
          expect.objectContaining({
            text: expect.stringContaining('Input validation error'),
          }),
        ],
      });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  describe('sessions', () => {
    it('stores the key and the member that opened the session', async () => {
      const { service } = harness();

      const session = await openSession(service);

      expect(session).toMatchObject({
        apiKeyId: 'key-1',
        memberId: 'member-1',
        workspaceId: 'workspace-1',
      });
    });

    it('hands the message to the transport of the key that opened the session', async () => {
      const { service } = harness();
      const session = await openSession(service);
      const res = jsonResponse();

      await service.handleMessage(
        messageRequest(session.transport.sessionId),
        res as unknown as NodeResponse,
        principal,
        'workspace-1',
      );

      expect(session.transport.handlePostMessage).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('rejects a message from another key with 403 and does not deliver it', async () => {
      const { service } = harness();
      const session = await openSession(service);
      const res = jsonResponse();

      await service.handleMessage(
        messageRequest(session.transport.sessionId),
        res as unknown as NodeResponse,
        { ...principal, apiKeyId: 'key-2' },
        'workspace-1',
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(session.transport.handlePostMessage).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown session', async () => {
      const { service } = harness();
      const res = jsonResponse();

      await service.handleMessage(
        messageRequest('nope'),
        res as unknown as NodeResponse,
        principal,
        'workspace-1',
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('rejects a message routed through another workspace with 403', async () => {
      const { service } = harness();
      const session = await openSession(service);
      const res = jsonResponse();

      await service.handleMessage(
        messageRequest(session.transport.sessionId),
        res as unknown as NodeResponse,
        principal,
        'workspace-2',
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(session.transport.handlePostMessage).not.toHaveBeenCalled();
    });

    it('rejects a message from the same key under another membership with 403', async () => {
      const { service } = harness();
      const session = await openSession(service);
      const res = jsonResponse();

      await service.handleMessage(
        messageRequest(session.transport.sessionId),
        res as unknown as NodeResponse,
        { ...principal, memberId: 'member-2' },
        'workspace-1',
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(session.transport.handlePostMessage).not.toHaveBeenCalled();
    });

    it('stamps lastSeenAt on every accepted POST and not on a refused one', async () => {
      const { service } = harness();
      const session = await openSession(service);
      const openedAt = session.lastSeenAt;

      jest.advanceTimersByTime(60_000);
      await service.handleMessage(
        messageRequest(session.transport.sessionId),
        jsonResponse() as unknown as NodeResponse,
        { ...principal, apiKeyId: 'key-2' },
        'workspace-1',
      );
      expect(session.lastSeenAt).toBe(openedAt);

      await service.handleMessage(
        messageRequest(session.transport.sessionId),
        jsonResponse() as unknown as NodeResponse,
        principal,
        'workspace-1',
      );
      expect(session.lastSeenAt).toBe(openedAt + 60_000);
    });
  });

  describe('session limits', () => {
    it('lets a key evict its own least recently used session instead of being refused', async () => {
      const { service } = harness();
      const first = await openSessionFor(service, keyOf(1));
      jest.advanceTimersByTime(10);
      const second = await openSessionFor(service, keyOf(1));
      jest.advanceTimersByTime(10);
      const third = await openSessionFor(service, keyOf(1));
      jest.advanceTimersByTime(10);
      // The first one is the oldest, but it is the one in use
      await service.handleMessage(
        messageRequest(first.transport.sessionId),
        jsonResponse() as unknown as NodeResponse,
        keyOf(1),
        'workspace-1',
      );

      const fourth = await openSessionFor(service, keyOf(1));
      await settle();

      expect(idsOf(service).sort()).toEqual(
        [first, third, fourth].map((s) => s.transport.sessionId).sort(),
      );
      expect(second.transport.close).toHaveBeenCalledTimes(1);
      expect(second.server.close).toHaveBeenCalledTimes(1);
    });

    it('never evicts another key to make room: refuses with 429 when the workspace is full', async () => {
      const { service } = harness();
      const others: SessionView[] = [];
      // 7 keys x up to 3 sessions fill the 20 slots of the workspace
      for (let n = 1; n <= 7; n += 1) {
        for (let i = 0; i < (n === 7 ? 2 : 3); i += 1) {
          others.push(await openSessionFor(service, keyOf(n)));
        }
      }
      expect(sessionsOf(service).size).toBe(20);

      const refused = service.handleSSEConnection(
        'workspace-1',
        keyOf(8),
        {} as NodeRequest,
        sseResponse(),
      );

      await expect(refused).rejects.toBeInstanceOf(HttpException);
      await expect(refused).rejects.toMatchObject({
        status: 429,
        message: 'Too many MCP sessions',
      });
      await settle();
      expect(sessionsOf(service).size).toBe(20);
      for (const session of others) {
        expect(session.transport.close).not.toHaveBeenCalled();
        expect(session.server.close).not.toHaveBeenCalled();
      }
    });

    it('lets a key already holding a session replace its own when the workspace is full', async () => {
      const { service } = harness();
      for (let n = 1; n <= 6; n += 1) {
        for (let i = 0; i < 3; i += 1) await openSessionFor(service, keyOf(n));
      }
      const mine = await openSessionFor(service, keyOf(7));
      await openSessionFor(service, keyOf(8));
      expect(sessionsOf(service).size).toBe(20);

      await openSessionFor(service, keyOf(7));
      await settle();

      expect(sessionsOf(service).size).toBe(20);
      expect(sessionsOf(service).has(mine.transport.sessionId)).toBe(false);
      expect(mine.server.close).toHaveBeenCalledTimes(1);
    });

    it('counts the workspaces apart', async () => {
      const { service } = harness();
      for (let n = 1; n <= 7; n += 1) {
        for (let i = 0; i < (n === 7 ? 2 : 3); i += 1) {
          await openSessionFor(service, keyOf(n));
        }
      }

      await expect(
        openSessionFor(service, keyOf(8), 'workspace-2'),
      ).resolves.toBeDefined();
    });

    it('refuses with 429 at the global ceiling without evicting anyone', async () => {
      const { service } = harness();
      (McpService as unknown as { MAX_SESSIONS: number }).MAX_SESSIONS = 2;
      try {
        const a = await openSessionFor(service, keyOf(1), 'workspace-1');
        const b = await openSessionFor(service, keyOf(2), 'workspace-2');

        await expect(
          service.handleSSEConnection(
            'workspace-3',
            keyOf(3),
            {} as NodeRequest,
            sseResponse(),
          ),
        ).rejects.toMatchObject({ status: 429 });
        await settle();

        expect(sessionsOf(service).size).toBe(2);
        expect(a.server.close).not.toHaveBeenCalled();
        expect(b.server.close).not.toHaveBeenCalled();
      } finally {
        (McpService as unknown as { MAX_SESSIONS: number }).MAX_SESSIONS = 500;
      }
    });
  });

  describe('session lifecycle', () => {
    const IDLE = 30 * 60 * 1000;

    it('closes the transport and the server of a session the client dropped', async () => {
      const { service } = harness();
      const res = sseResponse();
      const session = await openSessionFor(service, principal, 'workspace-1', res);
      const onClose = (res.on as jest.Mock).mock.calls.find(
        ([event]) => event === 'close',
      )?.[1] as () => void;

      onClose();
      await settle();

      expect(sessionsOf(service).size).toBe(0);
      expect(session.server.close).toHaveBeenCalled();
    });

    it('expires a session by idle time, not by age, and closes it', async () => {
      const { service } = harness();
      service.onModuleInit();
      try {
        const busy = await openSession(service);
        const idle = await openSessionFor(service, keyOf(2));

        // Busy is older than the TTL but keeps posting; idle never does
        jest.advanceTimersByTime(IDLE - 60_000);
        await service.handleMessage(
          messageRequest(busy.transport.sessionId),
          jsonResponse() as unknown as NodeResponse,
          principal,
          'workspace-1',
        );
        await jest.advanceTimersByTimeAsync(6 * 60 * 1000);

        expect(idsOf(service)).toEqual([busy.transport.sessionId]);
        expect(idle.transport.close).toHaveBeenCalledTimes(1);
        expect(idle.server.close).toHaveBeenCalledTimes(1);
      } finally {
        await service.onModuleDestroy();
      }
    });

    it('runs the sweep on an unref()ed timer that onModuleDestroy clears', async () => {
      const { service } = harness();
      const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');

      service.onModuleInit();
      const handle = setIntervalSpy.mock.results[0].value as NodeJS.Timeout;

      expect(handle.hasRef()).toBe(false);
      expect(jest.getTimerCount()).toBe(1);
      await service.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('closes every session when the module is destroyed', async () => {
      const { service } = harness();
      const a = await openSessionFor(service, keyOf(1));
      const b = await openSessionFor(service, keyOf(2));

      await service.onModuleDestroy();

      expect(sessionsOf(service).size).toBe(0);
      for (const session of [a, b]) {
        expect(session.transport.close).toHaveBeenCalled();
        expect(session.server.close).toHaveBeenCalled();
      }
    });

    it('logs and swallows an error raised while closing a session', async () => {
      const { service } = harness();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const session = await openSession(service);
      jest.spyOn(session.transport, 'close').mockRejectedValue(new Error('close failed'));
      jest.spyOn(session.server, 'close').mockRejectedValue(new TypeError('server close failed'));

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();

      const logged = warn.mock.calls.map(([message]) => String(message)).join('\n');
      expect(logged).toContain('close failed');
      expect(logged).toContain('TypeError');
    });
  });

  describe('logging', () => {
    it('warns with the error class and message when the transport reports an error', async () => {
      const { service } = harness();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const session = await openSession(service);

      session.transport.onerror?.(new RangeError('stream broke'));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('RangeError'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('stream broke'));
    });

    it('warns, naming the tool, when a tool fails to register, and serves the others', async () => {
      const { service, agentTool } = harness();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const broken = {
        get description(): string {
          throw new Error('no description');
        },
        inputSchema: z.object({}),
        execute: jest.fn(),
      };
      agentTool.getMcpTools.mockReturnValue({
        broken_tool: broken,
        ok_tool: tool({
          description: 'fine',
          inputSchema: z.object({}),
          execute: () => Promise.resolve({}),
        }),
      });

      await openSession(service);

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('broken_tool');
      expect(message).toContain('Error');
      expect(message).toContain('no description');
    });
  });

  it('pins the read set the MCP attack surface tools need on the key', () => {
    // withMcpCeiling requires every key of this set; the query tool checks the
    // same three on its fixed MCP scope (tools/attack-surface-query.tools.ts)
    expect([...MCP_FIXED_READ_SET]).toEqual([
      'asset.read',
      'vulnerability.read',
      'target.read',
    ]);
  });

  describe('permission ceiling given to the tools', () => {
    async function ceilingOf(h: Harness): Promise<() => Promise<string[]>> {
      await h.service.handleSSEConnection(
        'workspace-1',
        principal,
        {} as NodeRequest,
        sseResponse(),
      );
      const [workspaceId, ceiling] = h.agentTool.getMcpTools.mock
        .calls[0] as [string, () => Promise<string[]>];
      expect(workspaceId).toBe('workspace-1');
      return ceiling;
    }

    it("is the key's scopes limited to the owner's current permissions", async () => {
      const h = harness();
      const ceiling = await ceilingOf(h);

      await expect(ceiling()).resolves.toEqual(['asset.read']);
      expect(h.workspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
        'workspace-1',
        'user-1',
      );
    });

    it('is recomputed on every call, so a downgrade applies mid-session', async () => {
      const h = harness();
      const ceiling = await ceilingOf(h);
      await expect(ceiling()).resolves.toEqual(['asset.read']);

      h.workspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: 'member-1' },
        permissionKeys: [],
      });

      await expect(ceiling()).resolves.toEqual([]);
      // Plus the read that picked the session's write tools when it opened
      expect(h.authenticator.isActive).toHaveBeenCalledTimes(3);
      expect(h.authenticator.isActive).toHaveBeenCalledWith('key-1');
    });

    it('passes the caller with the ceiling read when the session opened', async () => {
      const h = harness();
      await ceilingOf(h);
      const caller = h.agentTool.getMcpTools.mock.calls[0][2] as McpCaller;

      expect(caller).toMatchObject({
        apiKeyId: 'key-1',
        userId: 'user-1',
        permissions: ['asset.read'],
      });
      // No initialize has reached the server yet
      expect(caller.clientName()).toBeUndefined();
    });

    it('still opens the session, with no write tools, when the ceiling fails', async () => {
      const h = harness();
      h.authenticator.isActive.mockResolvedValueOnce(false);
      await ceilingOf(h);
      const caller = h.agentTool.getMcpTools.mock.calls[0][2] as McpCaller;

      expect(caller.permissions).toEqual([]);
    });

    it('rejects when the key is no longer active', async () => {
      const h = harness();
      const ceiling = await ceilingOf(h);
      h.authenticator.isActive.mockResolvedValue(false);

      await expect(ceiling()).rejects.toBeInstanceOf(UnauthenticatedError);
    });

    it('rejects when the owner left the workspace', async () => {
      const h = harness();
      const ceiling = await ceilingOf(h);
      h.workspacesService.getMembershipWithPermissions.mockRejectedValue(
        new NotFoundError('not a member'),
      );

      await expect(ceiling()).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('rejects when the user rejoined as a different membership', async () => {
      const h = harness();
      const ceiling = await ceilingOf(h);
      h.workspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: 'member-2' },
        permissionKeys: ['asset.read'],
      });

      await expect(ceiling()).rejects.toBeInstanceOf(ForbiddenError);
    });
  });
});
