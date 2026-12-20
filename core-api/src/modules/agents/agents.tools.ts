import { firstMissingPermission } from '@/common/utils/permission-keys.util';
import { ForbiddenException, Injectable, Logger, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Tool } from 'ai';
import type { EventEmitter } from 'node:events';

import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { WorkspaceProxyGate } from '@/modules/workspace-proxies/workspace-proxy-gate';
import { WorkspacesService } from '@/modules/workspaces/workspaces.service';

import {
  AgentsApprovalsService,
  type ApprovalContext,
  type ApprovalSettings,
} from './agents.approvals';
import { AgentsGuardService, guardApprovalMeta } from './agents.guard';
import {
  agentFunctionsOf,
  buildAgentFunction,
  isOffered,
  MCP_WRITE_TOOLS,
  type AgentFunctionEntry,
  type AgentFunctionOptions,
} from './tools/agent-function';
import { ArtifactTools } from './tools/artifact.tools';
import { AttackSurfaceQueryTools } from './tools/attack-surface-query.tools';
import { BrowserTools } from './tools/browser.tools';
import { ConnectorTools } from './tools/connector.tools';
import { ExplorationControlTools } from './tools/exploration-control.tools';
import {
  deniedMessage,
  errorMessage,
  stableStringify,
  UPSTREAM_PROXY_REFUSAL,
} from './tools/helpers';
import { HttpRequestLogTools } from './tools/http-request-log.tools';
import { MemoryTools } from './tools/memory.tools';
import { OperatorTools } from './tools/operator.tools';
import { MCP_FIXED_READ_SET } from './tools/mcp-read-set';
import { ProjectBuildTools } from './tools/project-build.tools';
import { ProjectTools } from './tools/project.tools';
import { RemoteExecuteTools } from './tools/remote-execute.tool';
import { TodoTools } from './tools/todo.tools';
import type {
  AgentFunctionBuildContext,
  ExplorationRunContext,
  McpCaller,
  ToolCallOptions,
} from './tools/types';
import { VulnerabilityProposalTools } from './tools/vulnerability-proposal.tool';
import { WebFetchTools } from './tools/web-fetch.tool';
import { WorkspaceTools } from './tools/workspace.tools';
import { ForbiddenError } from '@/common/errors/domain.errors';
import { isNotFound, isUnauthenticated } from '@/common/errors/error-checks';

/**
 * The built-in tool classes, in the order the model sees their functions
 * (inside a class: the order the methods are written in).
 */
export const BUILTIN_TOOL_CLASSES: readonly Type[] = [
  WorkspaceTools,
  AttackSurfaceQueryTools,
  WebFetchTools,
  ConnectorTools,
  ProjectTools,
  ProjectBuildTools,
  VulnerabilityProposalTools,
  RemoteExecuteTools,
  HttpRequestLogTools,
  ExplorationControlTools,
  OperatorTools,
];

/** The tool classes of AgentTool: the built-ins and the per-run families. */
export const AGENT_TOOL_CLASSES: readonly Type[] = [
  ...BUILTIN_TOOL_CLASSES,
  TodoTools,
  MemoryTools,
  ArtifactTools,
];

const BUILTIN_FUNCTIONS = BUILTIN_TOOL_CLASSES.flatMap(agentFunctionsOf).map(
  ({ options }) => options,
);

/**
 * Built-in tools that only read OASM data (`readOnly: true`), so MANUAL runs
 * them without asking. Not retrieve_web_page: a URL it fetches can carry data
 * out.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(
  BUILTIN_FUNCTIONS.filter((o) => o.readOnly).map((o) => o.name),
);

/**
 * The read-only tools on the OASM MCP server (`mcp: true`): workspace data
 * lookups. MCP calls skip the approval flow, so the read-only filter here and
 * in `getMcpTools` keeps any other tool off the server; the only writes are
 * the allowlisted `MCP_WRITE_TOOLS`. The boot check in `agent-function.ts`
 * already refuses `mcp: true` without `readOnly` or an allowlisted
 * `mcpWrite`; the filter is the second line of defence.
 */
export const MCP_TOOLS: ReadonlySet<string> = new Set(
  BUILTIN_FUNCTIONS.filter((o) => o.mcp && o.readOnly).map((o) => o.name),
);
export { MCP_WRITE_TOOLS };

/**
 * The workspace permission keys each built-in tool needs: the key of the
 * HTTP route that reads or changes the same data, so the chat can never
 * reach what the API refuses the same member.
 */
export const TOOL_PERMISSIONS: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    BUILTIN_FUNCTIONS.flatMap((o) =>
      o.permissions === 'ungated' ? [] : [[o.name, o.permissions]],
    ),
  );

/**
 * Keys the MCP server needs on top of `TOOL_PERMISSIONS`: the attack surface
 * query checks a fixed read set instead of the caller's keys on MCP (it has no
 * user), so the key must hold that whole set for the tool to be offered
 * (`withMcpCeiling` requires every one of them). The set itself lives in
 * `tools/mcp-read-set.ts`, shared with the query tool.
 */
export { MCP_FIXED_READ_SET };
const MCP_EXTRA_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  describe_attack_surface: MCP_FIXED_READ_SET,
  query_attack_surface: MCP_FIXED_READ_SET,
};

const mcpRequiredPermissions = (name: string): readonly string[] => [
  ...(TOOL_PERMISSIONS[name] ?? []),
  ...(MCP_EXTRA_PERMISSIONS[name] ?? []),
];

const logger = new Logger('AgentTool');

/** The browser runs a container on a worker, like a shell command. */
const BROWSER_PERMISSIONS: readonly string[] = ['worker.write'];

/**
 * Whether the MCP session of `caller` is shown the write tool `options`: it
 * must be allowlisted and the key's ceiling at session start must hold its keys.
 */
function offersMcpWrite(
  options: AgentFunctionOptions,
  caller: McpCaller | undefined,
): boolean {
  return (
    options.mcpWrite === true &&
    MCP_WRITE_TOOLS.has(options.name) &&
    caller !== undefined &&
    !firstMissingPermission(
      caller.permissions,
      mcpRequiredPermissions(options.name),
    )
  );
}

/** Returned when an MCP call finds its API key revoked or its owner removed. */
const MCP_KEY_REFUSAL =
  'Not executed: the API key is no longer valid for this workspace.';

/** The refusal a tool call gets when `who` lacks the workspace permission `key`. */
const lacksPermission = (who: string, key: string): string =>
  `Not executed: ${who} lacks the "${key}" workspace permission for this.`;

/** What the approval gate reads off a tool. */
interface GateableTool {
  description?: unknown;
  metadata?: unknown;
  execute: (params: unknown, options: ToolCallOptions) => Promise<unknown>;
}

/**
 * The parts of a tool the gates read. Through `unknown`: comparing the AI
 * SDK's Tool type with another type is too deep for the type checker.
 */
const gateable = (toolDef: Tool) => toolDef as unknown as GateableTool;

/**
 * An MCP tool counts as read-only when its server says so and does not say
 * it reaches the outside world (same reason as retrieve_web_page).
 */
function isReadOnlyMcpTool(metadata: unknown): boolean {
  const annotations = (metadata as { annotations?: Record<string, unknown> })
    ?.annotations;
  return (
    annotations?.readOnlyHint === true && annotations.openWorldHint !== true
  );
}

/**
 * Builds a run's tool set from the @AgentFunction methods of the tool
 * classes (./tools) and puts each tool behind its gates: the member's
 * workspace permission, then the guard and the approval flow.
 */
@Injectable()
export class AgentTool {
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly workspacesService: WorkspacesService,
    private readonly approvals: AgentsApprovalsService,
    private readonly guard: AgentsGuardService,
    private readonly proxyGate: WorkspaceProxyGate,
  ) {}

  /** Todo tools (set_todos, append_todo, transition_todo), for the main agent only. */
  getTodoTools(
    workspaceId: string,
    conversationId: string,
    emitter?: EventEmitter,
  ): Record<string, Tool> {
    return this.build([TodoTools], { workspaceId, conversationId, emitter });
  }

  getMemoryTools(
    workspaceId: string,
    userId: string,
    conversationId: string,
  ): Record<string, Tool> {
    return this.build([MemoryTools], { workspaceId, userId, conversationId });
  }

  /** save_file (the user's private Files) and save_template (workspace templates). */
  getArtifactTools(
    workspaceId: string,
    userId: string,
    conversationId: string,
  ): Record<string, Tool> {
    return this.build([ArtifactTools], {
      workspaceId,
      userId,
      conversationId,
    });
  }

  /**
   * The OASM MCP server's tools: the read-only `mcp: true` ones, plus the
   * allowlisted writes (`MCP_WRITE_TOOLS`) when `caller` is given and its
   * session-start ceiling holds their keys. MCP has no approval flow and no
   * user; the caller is an API key, so every call first asks
   * `permissionCeiling` for what the key may use right now and needs the
   * tool's keys in it (the chat's rule, read at call time). The ceiling throws
   * `UnauthenticatedError` / `ForbiddenError` when the key or its owner's
   * membership is gone: the call is refused.
   */
  getMcpTools(
    workspaceId: string,
    permissionCeiling: () => Promise<string[]>,
    caller?: McpCaller,
  ): Record<string, Tool> {
    const ctx: AgentFunctionBuildContext = {
      workspaceId,
      ...(caller ? { mcpCaller: caller } : {}),
    };
    const tools: Record<string, Tool> = {};
    for (const cls of BUILTIN_TOOL_CLASSES) {
      const instance = this.moduleRef.get<object>(cls);
      for (const entry of agentFunctionsOf(cls)) {
        if (!entry.options.mcp) continue;
        if (!entry.options.readOnly && !offersMcpWrite(entry.options, caller)) {
          continue;
        }
        const { name } = entry.options;
        tools[name] = this.withMcpCeiling(
          mcpRequiredPermissions(name),
          buildAgentFunction(instance, entry, ctx),
          permissionCeiling,
        );
      }
    }
    return tools;
  }

  /** Wraps an MCP tool so a call runs only when the key's current ceiling holds `required`. */
  private withMcpCeiling(
    required: readonly string[],
    toolDef: Tool,
    permissionCeiling: () => Promise<string[]>,
  ): Tool {
    const gated = gateable(toolDef);
    const { execute: original } = gated;
    return {
      ...gated,
      execute: async (params: unknown, options: ToolCallOptions) => {
        let held: string[];
        try {
          held = await permissionCeiling();
        } catch (error) {
          if (
            isUnauthenticated(error) ||
            error instanceof ForbiddenError ||
            error instanceof ForbiddenException
          ) {
            return { error: MCP_KEY_REFUSAL };
          }
          throw error;
        }
        const missingKey = firstMissingPermission(held, required);
        if (missingKey) {
          return {
            error: lacksPermission('the API key', missingKey),
          };
        }
        return original(params, options);
      },
    } satisfies GateableTool as unknown as Tool;
  }

  /**
   * The built-in tools for `agentMode`, run on behalf of `userId`: every call
   * first needs that member's workspace permission (the function's
   * `permissions`), then goes through the approval flow when given. With
   * `projectId` (the conversation's project) the project-aware tools are
   * locked to it. `agentName` names the agent definition running them (a
   * subagent); tools that record provenance (propose_vulnerability) use it.
   * `subagentId` is that subagent's run, for the HTTP logs of its commands.
   */
  getTools(
    workspaceId: string,
    userId: string,
    agentMode: AgentMode,
    emitter?: EventEmitter,
    conversationId?: string,
    approval?: ApprovalSettings,
    projectId?: string | null,
    agentName?: string,
    subagentId?: string,
    exploration?: ExplorationRunContext,
  ): Record<string, Tool> {
    return this.build(BUILTIN_TOOL_CLASSES, {
      workspaceId,
      userId,
      mode: agentMode,
      emitter,
      conversationId,
      approval,
      projectId,
      agentName,
      subagentId,
      exploration,
    });
  }

  /**
   * The agent browser's tools (`BrowserTools`) for a run, behind the gates of
   * a `worker.write`, `networkEgress` function. Tools that change page state
   * go through the guard and an approval with the tool name and its JSON
   * arguments; the manifest's read-only tools pass without a prompt. Without
   * `approval` (a read-only subagent) only the read-only ones are offered.
   * None in Ask mode, without the manifest's browser, or for a member who
   * lacks `worker.write` now (re-checked on every call).
   */
  async getBrowserTools(
    ctx: AgentFunctionBuildContext,
  ): Promise<Record<string, Tool>> {
    const built = this.moduleRef.get(BrowserTools).build(ctx);
    if (!built) return {};
    // Fails closed without failing the turn: the run just has no browser
    let refused: string | null;
    try {
      refused = await this.permissionRefusal(
        BROWSER_PERMISSIONS,
        ctx.workspaceId,
        ctx.userId ?? '',
      );
    } catch (error) {
      logger.warn(
        `Browser tools left out, membership of ${ctx.userId ?? '?'} in workspace ${ctx.workspaceId} not read: ${errorMessage(error)}`,
      );
      return {};
    }
    if (refused) return {};
    const tools: Record<string, Tool> = {};
    for (const [name, toolDef] of Object.entries(built.tools)) {
      const readOnly = built.readOnly.has(name);
      if (!readOnly && !ctx.approval) continue;
      tools[name] = this.gate(
        toolDef,
        {
          method: name,
          options: {
            name,
            description: '',
            permissions: BROWSER_PERMISSIONS,
            readOnly,
            networkEgress: true,
          },
        },
        ctx,
      );
    }
    return tools;
  }

  /** Stops an agent's browser session; best effort, never throws. */
  closeBrowser(
    workspaceId: string,
    conversationId: string,
    subagentRunId?: string,
  ): Promise<boolean> {
    return this.moduleRef
      .get(BrowserTools)
      .close(workspaceId, conversationId, subagentRunId);
  }

  /** The functions of `classes` the run offers, each behind its gates. */
  private build(
    classes: readonly Type[],
    ctx: AgentFunctionBuildContext,
  ): Record<string, Tool> {
    const tools: Record<string, Tool> = {};
    for (const cls of classes) {
      const instance = this.moduleRef.get<object>(cls);
      for (const entry of agentFunctionsOf(cls)) {
        if (!isOffered(entry.options, ctx, instance)) continue;
        tools[entry.options.name] = this.gate(
          buildAgentFunction(instance, entry, ctx),
          entry,
          ctx,
        );
      }
    }
    return tools;
  }

  /**
   * The permission check first, so nobody is asked to approve what the
   * member may not do; then the upstream proxy check for network tools, so
   * nobody is asked to approve a call that cannot run; then the guard and the
   * approval flow (a self-gated function runs those inside its own execute).
   */
  private gate(
    toolDef: Tool,
    { options }: AgentFunctionEntry,
    ctx: AgentFunctionBuildContext,
  ): Tool {
    const { approval } = ctx;
    let gated = toolDef;
    // Wrapped inside out: the approval wrapper goes on first so the
    // permission wrapper, added last, runs first. Keep this order.
    if (approval && (options.gate ?? 'approval') === 'approval') {
      gated = this.withApproval(
        options.name,
        gated,
        // Read at call time: the run's approval settings may change mid-run
        () => ({
          ...approval,
          workspaceId: ctx.workspaceId,
          conversationId: ctx.conversationId ?? '',
        }),
        ctx.emitter,
        options.readOnly === true,
      );
    }
    if (options.networkEgress) {
      gated = this.withUpstreamProxyCheck(gated, ctx.workspaceId);
    }
    if (options.permissions !== 'ungated') {
      gated = this.withPermission(
        options.permissions,
        gated,
        ctx.workspaceId,
        ctx.userId ?? '',
      );
    }
    return gated;
  }

  /** Applies the same approval gate to dynamically discovered MCP tools. */
  wrapExternalToolsWithApproval(
    tools: Record<string, Tool>,
    workspaceId: string,
    conversationId: string,
    approval: ApprovalSettings,
    emitter?: EventEmitter,
  ): Record<string, Tool> {
    return Object.fromEntries(
      Object.entries(tools).map(([name, toolDef]) => [
        name,
        this.withApproval(
          name,
          toolDef,
          () => ({ ...approval, workspaceId, conversationId }),
          emitter,
          isReadOnlyMcpTool(gateable(toolDef).metadata),
          true,
        ),
      ]),
    );
  }

  /**
   * Applies the approval gate to tools built outside this class (e.g. the
   * subagent tools), so the approval mode and the guard still apply to them.
   */
  gateTools(
    tools: Record<string, Tool>,
    workspaceId: string,
    conversationId: string,
    approval: ApprovalSettings,
    emitter: EventEmitter | undefined,
    readOnly: boolean,
  ): Record<string, Tool> {
    return Object.fromEntries(
      Object.entries(tools).map(([name, toolDef]) => [
        name,
        this.withApproval(
          name,
          toolDef,
          () => ({ ...approval, workspaceId, conversationId }),
          emitter,
          readOnly,
        ),
      ]),
    );
  }

  /**
   * Wraps a tool so a call runs only when `userId` holds the `required`
   * keys, read at call time (a revoked key stops the next call), with the
   * API guard's rule.
   */
  private withPermission(
    required: readonly string[],
    toolDef: Tool,
    workspaceId: string,
    userId: string,
  ): Tool {
    const gated = gateable(toolDef);
    const { execute: original } = gated;
    return {
      ...gated,
      execute: async (params: unknown, options: ToolCallOptions) => {
        const refused = await this.permissionRefusal(
          required,
          workspaceId,
          userId,
        );
        if (refused) return { error: refused };
        return original(params, options);
      },
    } satisfies GateableTool as unknown as Tool;
  }

  /**
   * Checked once when the call starts: a proxy enabled while the call runs
   * does not stop it.
   */
  private withUpstreamProxyCheck(toolDef: Tool, workspaceId: string): Tool {
    const gated = gateable(toolDef);
    const { execute: original } = gated;
    return {
      ...gated,
      execute: async (params: unknown, options: ToolCallOptions) => {
        if (await this.proxyGate.hasEnabledProxies(workspaceId)) {
          return { error: UPSTREAM_PROXY_REFUSAL };
        }
        return original(params, options);
      },
    } satisfies GateableTool as unknown as Tool;
  }

  /** Why `userId` may not run a tool needing `required` here, or null when they may. */
  private async permissionRefusal(
    required: readonly string[],
    workspaceId: string,
    userId: string,
  ): Promise<string | null> {
    let permissionKeys: string[];
    try {
      ({ permissionKeys } =
        await this.workspacesService.getMembershipWithPermissions(
          workspaceId,
          userId,
        ));
    } catch (error) {
      if (isNotFound(error)) {
        return 'Not executed: the user is not a member of this workspace.';
      }
      throw error;
    }
    const missingKey = firstMissingPermission(permissionKeys, required);
    return missingKey
      ? lacksPermission('the user', missingKey)
      : null;
  }

  /**
   * Wraps a tool so each call goes through the guard (workspace rules, scope;
   * the built-in deny list for `external` MCP tools) and then the approval
   * flow, in any agent mode. (Self-gated functions gate themselves.)
   */
  private withApproval(
    name: string,
    toolDef: Tool,
    ctx: () => ApprovalContext,
    emitter?: EventEmitter,
    readOnly = false,
    external = false,
  ): Tool {
    const gated = gateable(toolDef);
    const { execute: original, description, metadata } = gated;
    return {
      ...gated,
      execute: async (params: unknown, options: ToolCallOptions) => {
        const context = ctx();
        const verdict = await this.guard.evaluate({
          tool: name,
          input: params,
          workspaceId: context.workspaceId,
          conversationId: context.conversationId,
          builtin: external,
        });
        if (verdict.action === 'deny') {
          return { error: verdict.message, policy: verdict.policy };
        }
        const decision = await this.approvals.authorize(
          `${name} ${stableStringify(params)}`,
          options.toolCallId,
          context,
          emitter,
          {
            tool: name,
            ...guardApprovalMeta(verdict, description),
            toolMetadata:
              typeof metadata === 'object' && metadata !== null
                ? (metadata as Record<string, unknown>)
                : undefined,
            input: params,
            readOnly,
          },
          options.abortSignal,
        );
        if (!decision.allowed) {
          return {
            error: deniedMessage('Tool call', decision),
            ...('policy' in verdict ? { policy: verdict.policy } : {}),
          };
        }
        return original(params, options);
      },
    } satisfies GateableTool as unknown as Tool;
  }
}
