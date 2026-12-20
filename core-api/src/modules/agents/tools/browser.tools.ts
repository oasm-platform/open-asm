import { Injectable, Logger } from '@nestjs/common';
import { jsonSchema, tool, type Tool } from 'ai';
import { createHash, randomUUID } from 'node:crypto';

import { AgentMode } from '@/modules/agents/enums/agent.enums';
import {
  type AgentBrowserTool,
  ConnectorRegistryService,
} from '@/modules/connectors/connector-registry.service';
import { RemoteExecuteService } from '@/modules/remote-execute/remote-execute.service';

import { errorMessage, stableStringify } from './helpers';
import type { AgentFunctionBuildContext, ToolCallOptions } from './types';

const logger = new Logger('BrowserTools');

/**
 * The skill, or the `tools:` allowlist token, that gives an agent definition
 * every browser tool.
 */
export const BROWSER_TOOL_GROUP = 'browser';

/** The page after a browser action, for the user's Browser panel. */
export interface BrowserScreenshotEvent {
  toolCallId: string;
  /** The tool and its arguments */
  command: string;
  /** Base64 image (PNG from Obscura) */
  image: string;
  /** The browser session (`b-<64 hex>`) the action ran in */
  browserSessionId?: string;
  /** The subagent that ran the action; unset for the main agent */
  subagent?: { id: string; name: string };
}

/**
 * The browser session of one agent: the main agent of a conversation, or one
 * subagent run. Opaque to the worker; it starts one Obscura container per key.
 */
export function browserSessionKey(
  conversationId: string,
  subagentRunId?: string,
): string {
  const digest = createHash('sha256')
    .update(`${conversationId}:${subagentRunId ?? 'main'}`)
    .digest('hex');
  return `b-${digest}`;
}

/** Whether an agent definition asks for the browser (skill or tool token). */
export function wantsBrowser(metadata: {
  skills?: readonly string[];
  tools?: readonly string[];
}): boolean {
  return (
    (metadata.skills ?? []).includes(BROWSER_TOOL_GROUP) ||
    (metadata.tools ?? []).includes(BROWSER_TOOL_GROUP)
  );
}

/** What the model gets of a browser call. */
export type BrowserToolResult = string | { error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The text blocks of an MCP `tools/call` response. Image blocks are dropped:
 * pages are for the user, never the model.
 */
export function mcpResultForModel(response: unknown): BrowserToolResult {
  if (!isRecord(response)) {
    return { error: 'the browser sent a response that is not a JSON-RPC message' };
  }
  if (isRecord(response.error)) {
    const { message } = response.error;
    return {
      error:
        typeof message === 'string' && message
          ? message
          : 'the browser call failed',
    };
  }
  const result = isRecord(response.result) ? response.result : {};
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .flatMap((block) =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('\n');
  if (result.isError === true) {
    return { error: text || 'the browser tool failed' };
  }
  return text;
}

/**
 * The agent browser: one AI SDK tool per tool of Obscura's MCP server, as the
 * connector manifest lists them (Obscura's own names, descriptions and
 * schemas). A call is forwarded as a JSON-RPC `tools/call` to the agent's
 * session on the conversation's worker. Built ungated: `AgentTool` adds the
 * permission, upstream proxy, guard and approval gates.
 */
@Injectable()
export class BrowserTools {
  constructor(
    readonly connectorRegistry: ConnectorRegistryService,
    readonly remoteExecuteService: RemoteExecuteService,
  ) {}

  /**
   * The browser tools of an Agent-mode run with a conversation, and which of
   * them only read the page; null when the run or the manifest has none.
   */
  build(
    ctx: AgentFunctionBuildContext,
  ): { tools: Record<string, Tool>; readOnly: ReadonlySet<string> } | null {
    if (ctx.mode !== AgentMode.AGENT || !ctx.conversationId) return null;
    const browser = this.connectorRegistry.getAgentBrowser();
    if (!browser) return null;
    const tools = Object.fromEntries(
      browser.tools.map((def) => [
        def.name,
        this.toTool(def, browser.readOnly.has(def.name), ctx),
      ]),
    );
    return { tools, readOnly: browser.readOnly };
  }

  /** Best effort: stops the agent's session on the conversation's pinned worker. */
  async close(
    workspaceId: string,
    conversationId: string,
    subagentRunId?: string,
  ): Promise<boolean> {
    try {
      return await this.remoteExecuteService.closeBrowser(
        { conversationId, workspaceId },
        browserSessionKey(conversationId, subagentRunId),
      );
    } catch (error) {
      logger.warn(
        `Browser session of conversation ${conversationId} not closed: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  private toTool(
    def: AgentBrowserTool,
    readOnly: boolean,
    ctx: AgentFunctionBuildContext,
  ): Tool {
    return tool({
      description: def.description,
      inputSchema: jsonSchema(def.inputSchema as Parameters<typeof jsonSchema>[0]),
      execute: (args: unknown, call?: Partial<ToolCallOptions>) =>
        this.call(def.name, args, !readOnly, ctx, call),
    });
  }

  private async call(
    name: string,
    args: unknown,
    liveView: boolean,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
  ): Promise<BrowserToolResult> {
    const conversationId = ctx.conversationId ?? '';
    // Read at call time, like the connector images: a manifest reload applies
    const image = this.connectorRegistry.getAgentBrowser()?.image;
    if (!image) return { error: 'the browser is not available on this platform' };
    const sessionKey = browserSessionKey(conversationId, ctx.subagentId);
    const toolArgs = isRecord(args) ? args : {};
    let reply: { response: unknown; image?: string };
    try {
      reply = await this.remoteExecuteService.callBrowser({
        workspaceId: ctx.workspaceId,
        conversationId,
        sessionKey,
        body: {
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: { name, arguments: toolArgs },
        },
        liveView,
        image,
        abortSignal: call?.abortSignal,
      });
    } catch (error) {
      // BrowserCallError texts are written for the model; so is "no worker"
      return { error: errorMessage(error) };
    }
    if (reply.image) {
      ctx.emitter?.emit('browser-screenshot', {
        toolCallId: call?.toolCallId ?? '',
        command: `${name} ${stableStringify(toolArgs)}`,
        image: reply.image,
        browserSessionId: sessionKey,
      } satisfies BrowserScreenshotEvent);
    }
    return mcpResultForModel(reply.response);
  }
}
