import {
  API_GLOBAL_PREFIX,
  INVALID_API_KEY_MESSAGE,
} from '@/common/constants/app.constants';
import { ForbiddenError, UnauthenticatedError } from '@/common/errors/domain.errors';
import { isNotFound } from '@/common/errors/error-checks';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticator,
  type ApiKeyPrincipal,
} from '@/common/interfaces/api-key-principal.interface';
import { effectivePermissions } from '@/common/utils/permission-keys.util';
import { AgentTool } from '@/modules/agents/agents.tools';
import { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { z } from 'zod';

interface AiToolLike {
  description: string;
  inputSchema: z.ZodTypeAny;
  execute: (
    args: unknown,
    options?: { toolCallId?: string },
  ) => Promise<unknown>;
}

interface McpSession {
  transport: SSEServerTransport;
  server: McpServer;
  workspaceId: string;
  /** The key that opened the session: only it may post messages to it. */
  apiKeyId: string;
  /** The member that key acts for; a membership that changed ends the session's calls. */
  memberId: string;
  /** Last accepted POST (or the connection itself); idle time is measured from it. */
  lastSeenAt: number;
}

/** Class and message of an error, nothing else: never a request, header, token or tool argument. */
function describeError(error: unknown): string {
  return error instanceof Error
    ? `${error.constructor.name}: ${error.message}`
    : 'a non-Error value was thrown';
}

/** Extracts the raw object shape expected by the MCP SDK tool API. */
function schemaToShape(schema: z.ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodObject) {
    return schema.shape as Record<string, unknown>;
  }
  return {};
}

@Injectable()
export class McpService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(McpService.name);
  private readonly sessions = new Map<string, McpSession>();

  /** A session with no accepted POST for this long is closed. */
  private static readonly IDLE_TTL = 30 * 60 * 1000;
  private static readonly SWEEP_INTERVAL = 5 * 60 * 1000;
  /**
   * Caps by who holds the session. A full cap refuses the newcomer (429) or, when
   * the caller's own key already holds a session, replaces that key's least
   * recently used one; another key's session is never evicted to make room.
   */
  private static readonly MAX_SESSIONS_PER_KEY = 3;
  private static readonly MAX_SESSIONS_PER_WORKSPACE = 20;
  /** Process-wide ceiling, well above what the per-workspace caps allow in normal use. */
  private static readonly MAX_SESSIONS = 500;

  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly agentTool: AgentTool,
    private readonly workspacesService: WorkspacesService,
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly authenticator: ApiKeyAuthenticator,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      this.sweepIdle();
    }, McpService.SWEEP_INTERVAL);
    // The sweep must never keep the process alive on its own
    this.sweepTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const open = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(open.map((session) => this.closeQuietly(session)));
  }

  /** Forgets and closes every session idle for longer than the TTL. */
  private sweepIdle(now = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (now - session.lastSeenAt > McpService.IDLE_TTL) {
        this.sessions.delete(id);
        void this.closeQuietly(session);
      }
    }
  }

  /**
   * Closes the transport and the server of a session already out of the map.
   * Never rejects: a failing close is logged and the other one still runs.
   */
  private async closeQuietly(session: McpSession): Promise<void> {
    try {
      await session.transport.close();
    } catch (error) {
      this.logger.warn(`Closing an MCP transport failed: ${describeError(error)}`);
    }
    try {
      await session.server.close();
    } catch (error) {
      this.logger.warn(`Closing an MCP server failed: ${describeError(error)}`);
    }
  }

  /**
   * Frees the slot a new session of `apiKey` in `workspaceId` needs. Returns
   * the caller's own session it took out of the map (to close), null when
   * nothing was in the way, and throws 429 when a cap is hit and the caller
   * has no session of its own to give up. Synchronous on purpose: no other
   * connection can slip in between this check and the caller storing its
   * session.
   */
  private makeRoom(workspaceId: string, apiKey: ApiKeyPrincipal): McpSession | null {
    this.sweepIdle();
    const all = [...this.sessions.entries()];
    const own = all.filter(([, session]) => session.apiKeyId === apiKey.apiKeyId);
    const inWorkspace = all.filter(
      ([, session]) => session.workspaceId === workspaceId,
    ).length;
    const full =
      own.length >= McpService.MAX_SESSIONS_PER_KEY ||
      inWorkspace >= McpService.MAX_SESSIONS_PER_WORKSPACE ||
      all.length >= McpService.MAX_SESSIONS;
    if (!full) return null;

    // Ties keep the earlier connection: Map iterates in insertion order
    let victim: [string, McpSession] | undefined;
    for (const entry of own) {
      if (!victim || entry[1].lastSeenAt < victim[1].lastSeenAt) victim = entry;
    }
    if (!victim) {
      throw new HttpException(
        'Too many MCP sessions',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.sessions.delete(victim[0]);
    return victim[1];
  }

  async handleSSEConnection(
    workspaceId: string,
    apiKey: ApiKeyPrincipal,
    _req: NodeRequest,
    res: NodeResponse,
  ): Promise<void> {
    const evicted = this.makeRoom(workspaceId, apiKey);

    const messageEndpoint = `/${API_GLOBAL_PREFIX}/mcp/message`;
    const transport = new SSEServerTransport(messageEndpoint, res);
    const server = this.createMcpServer(workspaceId, apiKey);
    const sessionId = transport.sessionId;

    const now = Date.now();
    this.sessions.set(sessionId, {
      transport,
      server,
      workspaceId,
      apiKeyId: apiKey.apiKeyId,
      memberId: apiKey.memberId,
      lastSeenAt: now,
    });
    if (evicted) void this.closeQuietly(evicted);

    // The client dropped the stream (or a close above ran): forget the session
    transport.onclose = () => {
      const session = this.sessions.get(sessionId);
      if (!session) return;
      this.sessions.delete(sessionId);
      void this.closeQuietly(session);
    };

    transport.onerror = (error) => {
      this.logger.warn(`MCP transport error: ${describeError(error)}`);
    };

    try {
      await server.connect(transport);
    } catch (error) {
      const session = this.sessions.get(sessionId);
      if (session) {
        this.sessions.delete(sessionId);
        void this.closeQuietly(session);
      }
      throw error;
    }
  }

  async handleMessage(
    req: NodeRequest,
    res: NodeResponse,
    apiKey: ApiKeyPrincipal,
    workspaceId: string,
  ): Promise<void> {
    const sessionId = req.query.sessionId as string;
    const session = this.sessions.get(sessionId);

    if (!session) {
      res.status(404).json({ error: 'MCP session not found' });
      return;
    }

    // A session id alone is not a credential: only the key that opened it may
    // post, from the workspace and for the membership it was opened under
    if (session.apiKeyId !== apiKey.apiKeyId) {
      res.status(403).json({ error: 'MCP session belongs to another API key' });
      return;
    }
    // Defence in depth: the key-id match above already implies the same workspace
    // and member, since a key belongs to exactly one membership
    if (
      session.workspaceId !== workspaceId ||
      session.memberId !== apiKey.memberId
    ) {
      res.status(403).json({ error: 'MCP session belongs to another workspace member' });
      return;
    }

    session.lastSeenAt = Date.now();

    // Body is parsed by express.json() middleware (configured in McpServerModule)
    await session.transport.handlePostMessage(
      req,
      res,
      (req as unknown as Record<string, unknown>).body,
    );
  }

  private createMcpServer(
    workspaceId: string,
    apiKey: ApiKeyPrincipal,
  ): McpServer {
    const server = new McpServer({
      name: 'oasm-server',
      version: '1.0.0',
    });

    this.registerTools(server, workspaceId, apiKey);

    return server;
  }

  /**
   * What the key may use right now, for each tool call of its session: the key
   * must still be active, its owner must still hold the same membership, and
   * the key's scopes are limited to the owner's current permissions. Nothing is
   * cached, so a revocation or a downgrade applies to the next call.
   */
  private permissionCeiling(
    workspaceId: string,
    apiKey: ApiKeyPrincipal,
  ): () => Promise<string[]> {
    return async () => {
      if (!(await this.authenticator.isActive(apiKey.apiKeyId))) {
        throw new UnauthenticatedError(INVALID_API_KEY_MESSAGE);
      }
      let membership: { id: string };
      let permissionKeys: string[];
      try {
        ({ membership, permissionKeys } =
          await this.workspacesService.getMembershipWithPermissions(
            workspaceId,
            apiKey.userId,
          ));
      } catch (error) {
        if (isNotFound(error)) {
          throw new ForbiddenError('The key owner is not a member of this workspace');
        }
        throw error;
      }
      if (membership.id !== apiKey.memberId) {
        throw new ForbiddenError('The key owner is not a member of this workspace');
      }
      return effectivePermissions(permissionKeys, apiKey.scopes);
    };
  }

  private registerTools(
    server: McpServer,
    workspaceId: string,
    apiKey: ApiKeyPrincipal,
  ): void {
    const allTools = this.agentTool.getMcpTools(
      workspaceId,
      this.permissionCeiling(workspaceId, apiKey),
    );

    for (const [name, toolInstance] of Object.entries(allTools)) {
      try {
        // Through unknown: comparing the AI SDK's Tool type is too deep
        this.registerToolOnServer(
          server,
          name,
          toolInstance as unknown as AiToolLike,
        );
      } catch (error) {
        // One broken tool must not take the session down, but it must be seen
        this.logger.warn(
          `Skipping MCP tool '${name}', registration failed: ${describeError(error)}`,
        );
      }
    }
  }

  private registerToolOnServer(server: McpServer, name: string, aiTool: AiToolLike): void {
    const execute = aiTool.execute;

    const shape = schemaToShape(aiTool.inputSchema);

    server.tool(name, aiTool.description, shape, async (...args: unknown[]) => {
      try {
        const result = await execute(args[0]);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        };
      } catch {
        return {
          content: [{ type: 'text' as const, text: 'Error: Internal error' }],
          isError: true,
        };
      }
    });
  }
}
