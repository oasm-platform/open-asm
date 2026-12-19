import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import { RemoteExecuteService } from '@/modules/remote-execute/remote-execute.service';
import { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import { RedisService } from '@/services/redis/redis.service';

import { AgentsApprovalsService, type ApprovalDecision } from '../agents.approvals';
import {
  AgentsGuardService,
  guardApprovalMeta,
  type ToolPolicy,
} from '../agents.guard';
import { saveHttpLogSession } from '../http-requests/http-log-session';
import { AgentFunction } from './agent-function';
import { pageForModel } from './connector.tools';
import { deniedMessage } from './helpers';
import { runOncePerToolCall } from './idempotency';
import type { AgentFunctionContext } from './types';

/** stderr kept in the model's result; it is not paged like stdout */
const STDERR_MAX_CHARS = 4 * 1024;

const logger = new Logger('RemoteExecuteTools');

/** The page after a browser command, for the user's Browser panel. */
export interface BrowserScreenshotEvent {
  toolCallId: string;
  command: string;
  /** Base64 JPEG */
  image: string;
  /** The browser session (`b-<id>`) the command ran in */
  browserSessionId?: string;
  /** The subagent that ran the command; unset for the main agent */
  subagent?: { id: string; name: string };
}

/**
 * The browser session a command ran in: the one it names with `-s`, or the
 * one `browser open` started (the first line of its output).
 */
export function browserSessionOf(
  command: string,
  stdout: string,
): string | undefined {
  return (
    /(?:^|\s)-s\s+(b-[0-9a-f]{32})(?=\s|$)/.exec(command)?.[1] ??
    /^session: (b-[0-9a-f]{32})\r?$/m.exec(stdout)?.[1]
  );
}

const inputSchema = z.object({
  command: z.string().min(1).describe('Shell command to execute'),
});

/** The result of a command that did not run: refused, or not checked for a repeat */
const refusal = (
  id: string,
  command: string,
  error: string,
  policy?: ToolPolicy,
) => ({
  id,
  command,
  stdout: '',
  stderr: '',
  exitCode: null,
  error,
  timedOut: false,
  ...(policy ? { policy } : {}),
});

@Injectable()
export class RemoteExecuteTools {
  constructor(
    readonly approvals: AgentsApprovalsService,
    readonly guard: AgentsGuardService,
    readonly remoteExecuteService: RemoteExecuteService,
    readonly redisService: RedisService,
    readonly workspacesService: WorkspacesService,
    readonly connectorRegistry: ConnectorRegistryService,
  ) {}

  /**
   * Gates itself on the raw command rather than going through AgentTool's
   * approval wrapper.
   */
  @AgentFunction({
    name: 'execute_remote_command',
    description: [
      "Run a shell command on this conversation's worker: OS utilities such as dig, curl, ping, whois, and browser commands (command starting with 'browser ').",
      'The screenshot connector runs only in scan jobs and cannot be called here; to show the user a page, run browser open <url>.',
      'Connector tools (type=connector, such as subfinder, httpx and naabu) do not run here: use run_tool_connector for them (screenshot is a connector too, but scan jobs only, see above).',
      'Params: command (required shell command string).',
      'Output: stdout (first 8KB), stderr, exitCode, error, timedOut, truncated, totalLines.',
      'The full stdout (not stderr) is kept for 1 hour under runId: when truncated is true read it with read_tool_output(runId), filtering with pattern. Cite runId in propose_vulnerability evidence.',
      'Warning: OS-level permissions, no PTY, strict timeout.',
      'When the env var OASM_TLS_INTERCEPTED=1 is set, HTTPS is decrypted by the worker proxy for logging: certificates, TLS version/cipher and raw request framing seen by tools come from the proxy, not the target, so do not report TLS-level findings from such a command.',
      'The user may reject a command; if so, do not retry it and propose an alternative.',
    ],
    inputSchema,
    // Runs a shell command on a worker
    permissions: ['worker.write'],
    modes: [AgentMode.AGENT],
    gate: 'self',
    networkEgress: true,
  })
  async executeRemoteCommand(
    input: z.infer<typeof inputSchema>,
    ctx: AgentFunctionContext,
  ) {
    // A retried call (same tool call id) gets the stored result, never a second
    // run. Fail closed: with Redis down nobody can tell, so the command waits.
    // A refusal is not kept (the same id may be retried after it); anything
    // after the push is, since the command may have run.
    let pushed = false;
    const outcome = await runOncePerToolCall(
      this.redisService,
      {
        conversationId: ctx.conversationId,
        toolCallId: ctx.toolCallId,
        fingerprint: JSON.stringify(input),
        scope: ctx.subagentId,
        // Once pushed the command may have run, whatever fails after it
        keepOnError: () => pushed,
        store: () => pushed,
      },
      () =>
        this.runCommand(input, ctx, () => {
          pushed = true;
        }),
    );
    if (outcome.kind === 'refused') {
      return refusal(randomUUID(), input.command, outcome.message);
    }
    return outcome.result;
  }

  private async runCommand(
    { command }: z.infer<typeof inputSchema>,
    ctx: AgentFunctionContext,
    onPush: () => void,
  ) {
    const { toolCallId, workspaceId, approval, emitter } = ctx;
    const conversationId = ctx.conversationId ?? '';
    const sessionId = randomUUID();

    const refused = (error: string, policy?: ToolPolicy) =>
      refusal(sessionId, command, error, policy);
    // Built-in deny list, workspace rules and scope, in every mode
    const verdict = await this.guard.evaluate({
      tool: 'execute_remote_command',
      input: { command },
      workspaceId,
      conversationId,
      builtin: true,
    });
    if (verdict.action === 'deny') {
      return refused(verdict.message, verdict.policy);
    }
    // Without an approval context (e.g. system-driven runs) nobody can
    // approve, so refuse rather than run unreviewed commands.
    const decision = approval
      ? await this.approvals.authorize(
          command,
          toolCallId,
          { ...approval, workspaceId, conversationId },
          emitter,
          {
            tool: 'execute_remote_command',
            ...guardApprovalMeta(
              verdict,
              'Run a shell command on a connected worker',
            ),
          },
          ctx.abortSignal,
        )
      : ({ allowed: false } satisfies ApprovalDecision);
    if (!decision.allowed) {
      return refused(
        deniedMessage('Command', decision),
        'policy' in verdict ? verdict.policy : undefined,
      );
    }

    const httpLogWriter = this.httpLogSessionWriter(ctx, sessionId);
    // Without a log session nothing stores the decrypted rows, and the
    // command would only see the proxy's certificates; a session that fails
    // to save turns interception off at push time.
    const interceptTls = httpLogWriter
      ? await this.interceptTlsFor(workspaceId)
      : false;
    onPush();
    const { image, ...result } = await this.remoteExecuteService.waitForResult(
      command,
      sessionId,
      conversationId,
      workspaceId,
      60_000,
      (event) => {
        emitter?.emit('remote-execute-output', { toolCallId, ...event });
      },
      ctx.abortSignal,
      httpLogWriter,
      { interceptTls, ...this.browserImageFor(command) },
    );
    // A browser command comes back with the page as a JPEG: a live view
    // for the user's Browser panel, never stored nor shown to the model
    if (image) {
      const browserSessionId = browserSessionOf(command, result.stdout);
      emitter?.emit('browser-screenshot', {
        toolCallId,
        command,
        image,
        ...(browserSessionId ? { browserSessionId } : {}),
      } satisfies BrowserScreenshotEvent);
    }
    // The live terminal already streamed everything; the model gets the
    // first page, since the result is resent on every later step
    const page = await pageForModel(
      this,
      conversationId,
      sessionId,
      result.stdout,
    );
    return {
      ...result,
      stdout: page.stdout,
      stderr: result.stderr.slice(0, STDERR_MAX_CHARS),
      truncated: page.truncated,
      totalLines: page.totalLines,
      ...(page.runId ? { runId: page.runId } : {}),
      ...(result.stderr.length > STDERR_MAX_CHARS
        ? { stderrTruncated: true }
        : {}),
    };
  }

  /**
   * A browser command carries the screenshot connector's image: the worker's
   * Obscura backend runs it. Read at send time so a manifest reload (registry
   * prefix) applies; with no connector the worker uses Chromium.
   */
  private browserImageFor(command: string): { browserImage?: string } {
    if (command !== 'browser' && !command.startsWith('browser ')) return {};
    const image = this.connectorRegistry.getConnector('screenshot')?.image;
    return image ? { browserImage: image } : {};
  }

  /**
   * Interception is opt-in: when the setting cannot be read, run the command
   * without it rather than failing the command or decrypting unasked.
   */
  private async interceptTlsFor(workspaceId: string): Promise<boolean> {
    try {
      const settings = await this.workspacesService.getAgentSettings(workspaceId);
      return settings.httpLogTlsIntercept;
    } catch (err) {
      logger.warn(
        `Agent settings of workspace ${workspaceId} not read, HTTPS interception off: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Records who the command runs for, so the worker's HTTP logs for this
   * session can be stored under the conversation. Without a conversation or
   * a user there is nobody to show them to. Logging is a side channel: a
   * Redis failure must never stop the command. Resolves whether the session
   * was saved.
   */
  private httpLogSessionWriter(
    ctx: AgentFunctionContext,
    sessionId: string,
  ): ((workerId: string) => Promise<boolean>) | undefined {
    const { conversationId, userId } = ctx;
    if (!conversationId || !userId) return undefined;
    return async (workerId) => {
      try {
        await saveHttpLogSession(this.redisService, sessionId, {
          workspaceId: ctx.workspaceId,
          conversationId,
          createdBy: userId,
          toolCallId: ctx.toolCallId || null,
          subagentId: ctx.subagentId ?? null,
          agentName: ctx.agentName ?? 'main',
          workerId,
        });
        return true;
      } catch (err) {
        logger.warn(
          `HTTP log session ${sessionId} not saved: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    };
  }
}
