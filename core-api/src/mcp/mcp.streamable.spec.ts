import type {
  ApiKeyAuthenticator,
  ApiKeyPrincipal,
} from '@/common/interfaces/api-key-principal.interface';
import type { AgentTool } from '@/modules/agents/agents.tools';
import type { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { tool } from 'ai';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { McpService } from './mcp.service';

jest.mock('@/common/utils/permission-keys.util', () => ({
  ...jest.requireActual<object>('@/common/utils/permission-keys.util'),
  effectivePermissions: jest.fn(
    (ownerKeys: string[], scopes: string[]) =>
      scopes.filter((scope) => ownerKeys.includes(scope)),
  ),
}));

const keyOf = (n: number): ApiKeyPrincipal => ({
  apiKeyId: `key-${n}`,
  publicId: `pub${n}`,
  name: 'ci',
  workspaceId: 'workspace-1',
  memberId: `member-${n}`,
  userId: `user-${n}`,
  scopes: ['asset.read'],
});

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'spec', version: '1' },
  },
};

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

describe('McpService Streamable HTTP', () => {
  let service: McpService;
  let server: Server;
  let url: string;

  const sessionsOf = () =>
    (service as unknown as { sessions: Map<string, unknown> }).sessions;

  /** The caller is named by the x-test-key header, standing in for AuthGuard. */
  const post = (headers: Record<string, string>, body: unknown) =>
    fetch(url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...headers },
      body: JSON.stringify(body),
    });

  const initialize = async (keyNumber = 1) => {
    const res = await post({ 'x-test-key': String(keyNumber) }, INITIALIZE);
    await res.text();
    return res;
  };

  beforeEach(async () => {
    const agentTool = {
      getMcpTools: jest.fn().mockReturnValue({
        echo: tool({
          description: 'Echoes the text back',
          inputSchema: z.object({ text: z.string() }),
          execute: ({ text }: { text: string }) => Promise.resolve({ text }),
        }),
      }),
    };
    const workspacesService = {
      getMembershipWithPermissions: jest.fn().mockResolvedValue({
        membership: { id: 'member-1' },
        permissionKeys: ['asset.read'],
      }),
    };
    const authenticator: jest.Mocked<ApiKeyAuthenticator> = {
      authenticate: jest.fn(),
      isActive: jest.fn().mockResolvedValue(true),
      touchLastUsed: jest.fn(),
    };
    service = new McpService(
      agentTool as unknown as AgentTool,
      workspacesService as unknown as WorkspacesService,
      authenticator,
    );

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        (req as unknown as { body?: unknown }).body = raw
          ? (JSON.parse(raw) as unknown)
          : undefined;
        const caller = keyOf(Number(req.headers['x-test-key'] ?? 1));
        void service.handleStreamableRequest(
          req as unknown as NodeRequest,
          res as unknown as NodeResponse,
          caller,
          'workspace-1',
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves the MCP handshake, tool listing and tool calls over a single endpoint', async () => {
    const client = new Client({ name: 'spec', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { 'x-test-key': '1' } },
      }),
    );

    const { tools } = await client.listTools();
    const result = await client.callTool({
      name: 'echo',
      arguments: { text: 'hi' },
    });

    expect(tools.map((t) => t.name)).toEqual(['echo']);
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ text: 'hi' }) },
    ]);
    await client.close();
  });

  it('issues a session id on initialize and keeps one session for it', async () => {
    const res = await initialize();

    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeTruthy();
    expect(sessionsOf().size).toBe(1);
  });

  it('refuses a request that has no session and is not an initialize', async () => {
    const res = await post(
      {},
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    );

    expect(res.status).toBe(400);
    expect(sessionsOf().size).toBe(0);
  });

  it('answers 404 for a session id the server does not know', async () => {
    const res = await post(
      { 'mcp-session-id': 'no-such-session' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    );

    expect(res.status).toBe(404);
  });

  it('refuses a session id presented by a different API key', async () => {
    const sessionId = (await initialize(1)).headers.get('mcp-session-id') ?? '';

    const res = await post(
      { 'mcp-session-id': sessionId, 'x-test-key': '2' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    );

    expect(res.status).toBe(403);
  });

  it('ends the session on DELETE', async () => {
    const sessionId = (await initialize()).headers.get('mcp-session-id') ?? '';

    const res = await fetch(url, {
      method: 'DELETE',
      headers: { 'mcp-session-id': sessionId, 'x-test-key': '1' },
    });
    await res.text();

    expect(res.status).toBe(200);
    expect(sessionsOf().size).toBe(0);
  });

  it('replaces the key\'s least recently used session once it holds the per-key maximum', async () => {
    const first = (await initialize()).headers.get('mcp-session-id');
    await initialize();
    await initialize();
    await initialize();
    await new Promise((resolve) => setImmediate(resolve));

    expect(sessionsOf().size).toBe(3);
    expect(sessionsOf().has(first ?? '')).toBe(false);
  });
});
