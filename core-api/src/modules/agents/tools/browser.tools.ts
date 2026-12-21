import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { jsonSchema, tool, type Tool } from 'ai';
import { createHash, randomUUID } from 'node:crypto';

import { AgentMode } from '@/modules/agents/enums/agent.enums';
import {
  type AgentBrowserTool,
  ConnectorRegistryService,
} from '@/modules/connectors/connector-registry.service';
import {
  BROWSER_NOT_DELIVERED_MESSAGE,
  BROWSER_UNSUPPORTED_MESSAGE,
  BrowserCallError,
  RemoteExecuteService,
} from '@/modules/remote-execute/remote-execute.service';
import { RedisService } from '@/services/redis/redis.service';

import { errorMessage, stableStringify } from './helpers';
import { runOncePerToolCall } from './idempotency';
import { AGENT_TOOL_OUTPUT_TTL_SECONDS, toolOutputKey } from './tool-output-store';
import type { AgentFunctionBuildContext, ToolCallOptions } from './types';

const logger = new Logger('BrowserTools');

/**
 * The skill, or the `tools:` allowlist token, that gives an agent definition
 * every browser tool.
 */
export const BROWSER_TOOL_GROUP = 'browser';

/** What the agent did to the element the pointer is on */
export type BrowserPointerAction = 'click' | 'type' | 'scroll';

/**
 * Where an action landed on the page: the center of its element as a fraction
 * (0..1) of the viewport, so the console can draw it on a screenshot of any
 * size. Obscura drives the page through the DOM, so this is derived, not a
 * real mouse position.
 */
export interface BrowserPointer {
  x: number;
  y: number;
  action: BrowserPointerAction;
}

/** The page after a browser action, for the user's Browser panel. */
export interface BrowserScreenshotEvent {
  toolCallId: string;
  /** The tool and its arguments */
  command: string;
  /** Base64 image (PNG from Obscura) */
  image: string;
  /** The browser session (`b-<64 hex>`) the action ran in */
  browserSessionId: string;
  /** The subagent that ran the action; unset for the main agent */
  subagent?: { id: string; name: string };
  /** Where the action landed; unset when its element could not be located */
  pointer?: BrowserPointer;
}

/** The tools that act on one element, and what the pointer shows for each */
const POINTER_ACTIONS: Readonly<Record<string, BrowserPointerAction>> = {
  browser_click: 'click',
  browser_fill: 'type',
  browser_type: 'type',
  browser_select_option: 'click',
  browser_scroll: 'scroll',
};

/**
 * The most one pointer lookup call may take. The page is untrusted and may
 * block its JS thread, so a lookup must never hold the action for long.
 */
const PROBE_BUDGET_MS = 3_000;

/** What a call returns when its run was cancelled before the action was sent */
const CANCELLED_MESSAGE = 'Not executed: the run was cancelled';

/** The CSS selector an action names, if it names one */
const selectorOf = (args: Record<string, unknown>): string | null =>
  typeof args.selector === 'string' && args.selector.trim() !== ''
    ? args.selector
    : null;

/** Whether an action names an element by ref */
const hasRef = (args: Record<string, unknown>): boolean =>
  typeof args.ref === 'string' && args.ref !== '';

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

/**
 * The most of one browser reply the model gets: enough for a snapshot and its
 * refs, while one outerHTML or storage dump (MBs) cannot become the prompt
 * that is resent on every step.
 */
export const BROWSER_RESULT_MAX_CHARS = 64 * 1024;

/** A call that failed before any worker got it: nothing can have happened. */
const neverSent = (error: unknown): boolean =>
  error instanceof ServiceUnavailableException ||
  (error instanceof BrowserCallError &&
    (error.message === BROWSER_UNSUPPORTED_MESSAGE ||
      error.message === BROWSER_NOT_DELIVERED_MESSAGE));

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
 * Records where the next click lands, as fractions of the viewport, under a
 * key of this call alone (concurrent clicks in one session never share a
 * value). The listener is capture-phase and removes itself.
 */
export function armClickExpression(key: string): string {
  const k = JSON.stringify(key);
  return `(() => { const k = ${k}; const h = (e) => { window[k] = JSON.stringify({ x: e.clientX / innerWidth, y: e.clientY / innerHeight }); document.removeEventListener('click', h, true); }; window[k + 'h'] = h; document.addEventListener('click', h, true); return 'armed'; })()`;
}

/** Reads what `armClickExpression` recorded and removes its key and listener */
export function readClickExpression(key: string): string {
  const k = JSON.stringify(key);
  return `(() => { const k = ${k}; const v = window[k]; document.removeEventListener('click', window[k + 'h'], true); delete window[k]; delete window[k + 'h']; return v || null; })()`;
}

/** The in-page expression that reads the viewport position of a selector's element */
export function pointerExpression(selector: string): string {
  return `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return JSON.stringify({ x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight }); })()`;
}

/** The position `pointerExpression` returned, from the MCP text; null when unusable */
export function parsePointerPosition(text: string): { x: number; y: number } | null {
  let value: unknown = text.trim();
  // The result may arrive as the JSON string itself or JSON-encoded again
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const { x, y } = value;
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  const inView = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  // (0, 0) is what an engine without layout reports for every event
  if (x === 0 && y === 0) return null;
  return inView(x) && inView(y) ? { x, y } : null;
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
    readonly redisService: RedisService,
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

  /**
   * Best effort: stops the main agent's session of a conversation on a known
   * worker, without looking up the pin (bulk deletes read the pins at once).
   * The caller checks that the worker has the browser.
   */
  async closeOnWorker(
    workerId: string,
    workspaceId: string,
    conversationId: string,
  ): Promise<boolean> {
    try {
      return await this.remoteExecuteService.closeBrowser(
        { workerId, workspaceId },
        browserSessionKey(conversationId),
      );
    } catch (error) {
      logger.warn(
        `Browser session of conversation ${conversationId} not closed on worker ${workerId}: ${errorMessage(error)}`,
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
        readOnly
          ? this.call(def.name, args, false, ctx, call)
          : this.callOnce(def.name, args, ctx, call),
    });
  }

  /**
   * An action runs once per tool call id: a retried id gets the stored
   * result. Fails open (Redis down runs it): the page state is the agent's
   * own, a repeated click is not a repeated shell command. A call no worker
   * got is not kept, so its retry runs.
   */
  private async callOnce(
    name: string,
    args: unknown,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
  ): Promise<BrowserToolResult> {
    let sent = false;
    const outcome = await runOncePerToolCall(
      this.redisService,
      {
        conversationId: ctx.conversationId,
        toolCallId: call?.toolCallId,
        fingerprint: `${name} ${stableStringify(args)}`,
        scope: ctx.subagentId,
        failOpen: true,
        store: () => sent,
      },
      () =>
        this.call(name, args, true, ctx, call, () => {
          sent = true;
        }),
    );
    return outcome.kind === 'refused' ? { error: outcome.message } : outcome.result;
  }

  private async call(
    name: string,
    args: unknown,
    liveView: boolean,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
    /** Called once a worker may have received the call */
    onSent?: () => void,
  ): Promise<BrowserToolResult> {
    const conversationId = ctx.conversationId ?? '';
    // Read at call time, like the connector images: a manifest reload applies
    const image = this.connectorRegistry.getAgentBrowser()?.image;
    if (!image) return { error: 'the browser is not available on this platform' };
    const sessionKey = browserSessionKey(conversationId, ctx.subagentId);
    const toolArgs = isRecord(args) ? args : {};
    const action = liveView ? POINTER_ACTIONS[name] : undefined;
    const selector = action ? selectorOf(toolArgs) : null;
    let pointer: BrowserPointer | undefined;
    let clickKey: string | undefined;
    if (action === 'click') {
      // Before the click: it may navigate away from the element
      if (selector) pointer = await this.measure(selector, action, sessionKey, ctx, call);
      // An opaque ref cannot be measured: the page reports where the click lands
      if (!pointer && (selector || hasRef(toolArgs))) {
        clickKey = await this.armClick(sessionKey, ctx, call);
      }
    }
    // A lookup that ran out the run's patience is not an action that was sent
    if (call?.abortSignal?.aborted) return { error: CANCELLED_MESSAGE };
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
      if (!neverSent(error)) onSent?.();
      // BrowserCallError texts are written for the model; so is "no worker"
      return { error: errorMessage(error) };
    }
    onSent?.();
    // After the action the page is as the screenshot shows it: a fill, a type
    // or a scroll may have moved the element into view
    if (action && action !== 'click' && selector) {
      pointer = await this.measure(selector, action, sessionKey, ctx, call);
    }
    if (clickKey) pointer = await this.readClick(clickKey, sessionKey, ctx, call);
    if (reply.image) {
      ctx.emitter?.emit('browser-screenshot', {
        toolCallId: call?.toolCallId ?? '',
        command: `${name} ${stableStringify(toolArgs)}`,
        image: reply.image,
        browserSessionId: sessionKey,
        ...(pointer ? { pointer } : {}),
      } satisfies BrowserScreenshotEvent);
    }
    return this.capped(mcpResultForModel(reply.response), conversationId);
  }

  /** One read-only tool call in the agent's session, for the pointer lookup: its text, or null */
  private async probe(
    name: string,
    args: Record<string, unknown>,
    sessionKey: string,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
  ): Promise<string | null> {
    const image = this.connectorRegistry.getAgentBrowser()?.image;
    if (!image) return null;
    const reply = await this.remoteExecuteService.callBrowser({
      workspaceId: ctx.workspaceId,
      conversationId: ctx.conversationId ?? '',
      sessionKey,
      body: {
        jsonrpc: '2.0',
        id: randomUUID(),
        method: 'tools/call',
        params: { name, arguments: args },
      },
      liveView: false,
      image,
      abortSignal: call?.abortSignal
        ? AbortSignal.any([call.abortSignal, AbortSignal.timeout(PROBE_BUDGET_MS)])
        : AbortSignal.timeout(PROBE_BUDGET_MS),
    });
    const result = mcpResultForModel(reply.response);
    return typeof result === 'string' ? result : null;
  }

  /**
   * The viewport position of a selector's element, for the live view's
   * pointer; undefined when it is not on the page or the lookup failed. Best
   * effort: it never fails the action, and each call stops at PROBE_BUDGET_MS.
   */
  private async measure(
    selector: string,
    action: BrowserPointerAction,
    sessionKey: string,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
  ): Promise<BrowserPointer | undefined> {
    try {
      const text = await this.probe(
        'browser_evaluate',
        { expression: pointerExpression(selector) },
        sessionKey,
        ctx,
        call,
      );
      const position = text ? parsePointerPosition(text) : null;
      return position ? { ...position, action } : undefined;
    } catch (error) {
      logger.debug(`Pointer not measured: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * Obscura's refs are opaque tokens the page cannot resolve, so a click on
   * one cannot be measured: this leaves a listener in the page that records
   * where the click lands, under a key of this call. Returns the key, or
   * undefined when the page did not take it.
   */
  private async armClick(
    sessionKey: string,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
  ): Promise<string | undefined> {
    const key = `__oasm_${randomUUID().replace(/-/g, '')}`;
    try {
      const armed = await this.probe(
        'browser_evaluate',
        { expression: armClickExpression(key) },
        sessionKey,
        ctx,
        call,
      );
      return armed ? key : undefined;
    } catch (error) {
      logger.debug(`Click listener not armed: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /** Where the armed listener saw the click land, if the page still has it; removes the listener */
  private async readClick(
    key: string,
    sessionKey: string,
    ctx: AgentFunctionBuildContext,
    call?: Partial<ToolCallOptions>,
  ): Promise<BrowserPointer | undefined> {
    try {
      const text = await this.probe(
        'browser_evaluate',
        { expression: readClickExpression(key) },
        sessionKey,
        ctx,
        call,
      );
      const position = text ? parsePointerPosition(text) : null;
      return position ? { ...position, action: 'click' } : undefined;
    } catch (error) {
      logger.debug(`Click position not read: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * Cuts a reply at BROWSER_RESULT_MAX_CHARS. The full text is kept for
   * read_tool_output like a command's stdout, when it can be.
   */
  private async capped(
    result: BrowserToolResult,
    conversationId: string,
  ): Promise<BrowserToolResult> {
    const text = typeof result === 'string' ? result : result.error;
    if (text.length <= BROWSER_RESULT_MAX_CHARS) return result;
    const runId = randomUUID();
    let kept = false;
    if (conversationId) {
      try {
        await this.redisService.setex(
          toolOutputKey(conversationId, runId),
          AGENT_TOOL_OUTPUT_TTL_SECONDS,
          text,
        );
        kept = true;
      } catch (error) {
        logger.warn(`Browser output ${runId} not kept: ${errorMessage(error)}`);
      }
    }
    const omitted = text.length - BROWSER_RESULT_MAX_CHARS;
    const note = [
      `[truncated: ${omitted} more characters`,
      kept
        ? `; the full text is kept for 1 hour as runId ${runId}, read it with read_tool_output if you have it`
        : '',
      '. Ask for less: max_chars on browser_snapshot / browser_markdown, limit on browser_links / browser_interactive_elements / browser_search, or a narrower selector or expression]',
    ].join('');
    const cut = `${text.slice(0, BROWSER_RESULT_MAX_CHARS)}\n${note}`;
    return typeof result === 'string' ? cut : { error: cut };
  }
}
