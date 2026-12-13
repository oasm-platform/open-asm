import {
  ConflictError,
  ForbiddenError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { AssetsService } from '@/modules/assets/assets.service';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isUUID } from 'class-validator';
import { In } from 'typeorm';
import { resolveAnchors } from '../domain/anchor-scope';
import {
  ExplorationTask,
  type DomainEvent,
  type GraphNode,
  type NodeContent,
} from '../domain/exploration-task.aggregate';
import {
  ExplorationRepository,
  type Anchor,
  type ClaimedIntent,
  type RequeuedTask,
  type RequeueStaleInput,
} from '../domain/exploration.repository';
import type { IntentStatus, NodeKind, TaskStatus } from '../domain/node-kind';
import { detectStagnation } from '../domain/stagnation';
import { EXPLORATION_EVENTS, type ExplorationEventPayload } from './exploration.events';
import { ExplorationSettings } from './exploration-settings';

const TITLE_MAX_LENGTH = 500;
const SUMMARY_MAX_LENGTH = 4_000;
const REASON_MAX_LENGTH = 1_000;
/** Serialized size of a node's `data` */
const DATA_MAX_LENGTH = 16_000;
const MAX_ANCHORS_PER_CALL = 500;
const MAX_SCOPE_ASSETS = 10_000;
/** A save that loses the optimistic race reloads and applies the write again */
const MAX_WRITE_ATTEMPTS = 5;

const OVERVIEW_MAX_CHARS = 12_000;
const OVERVIEW_TITLE_CHARS = 200;
const OVERVIEW_SUMMARY_CHARS = 300;

export interface StartExplorationInput {
  workspaceId: string;
  conversationId: string;
  createdBy: string;
  goal: string;
  /** Assets the run may anchor to; absent means the whole workspace */
  scopeAssetIds?: string[];
}

export interface StartedExploration {
  taskId: string;
  goalNodeId: string;
  /** Number of assets frozen into the scope, null for the whole workspace */
  scopeSize: number | null;
}

export interface NodeInput {
  workspaceId: string;
  taskId: string;
  title: string;
  summary?: string;
  data?: Record<string, unknown>;
  assetIds?: string[];
}

export interface AnchorResult {
  anchoredAssetIds: string[];
  rejectedAssetIds: string[];
}

export interface DispatchedIntent extends AnchorResult {
  intent: { id: string; title: string; version: number };
  /** The requested parent was missing or invalid, so the goal stands in */
  lineageFallback: boolean;
}

export interface RecordedNode extends AnchorResult {
  node: { id: string; kind: NodeKind; title: string };
}

export interface OverviewNode {
  id: string;
  kind: NodeKind;
  title: string;
  summary: string;
  status: IntentStatus | null;
  parents: string[];
}

export interface ExplorationOverview {
  taskId: string;
  status: TaskStatus;
  endReason: string | null;
  goal: string;
  graphVersion: number;
  lastPlannedVersion: number;
  counts: {
    intents: Record<IntentStatus, number>;
    facts: number;
    findings: number;
    hints: number;
  };
  coverage: { anchoredAssets: number; totalAssets: number; ratio: number };
  /** Normalized directions asked three times without a finding since */
  stagnation: string[];
  /** Newest first, without the goal, within a fixed character budget */
  nodes: OverviewNode[];
  truncated: boolean;
}

/** The text a writer sent, cut to the column and refused when blank */
function cleanTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new InvalidInputError('A title is required');
  return trimmed.slice(0, TITLE_MAX_LENGTH);
}

function cleanContent(input: Pick<NodeInput, 'title' | 'summary' | 'data'>): NodeContent {
  if (input.data && JSON.stringify(input.data).length > DATA_MAX_LENGTH) {
    throw new InvalidInputError('Node data is too large');
  }
  return {
    title: cleanTitle(input.title),
    summary: input.summary?.slice(0, SUMMARY_MAX_LENGTH),
    data: input.data,
  };
}

/**
 * Use cases of the exploration graph. It owns no LLM and no queue: the
 * planner and the workers (agents module) call it, and it announces what
 * changed on the in-process event emitter after each committed write.
 */
@Injectable()
export class ExplorationService {
  private readonly logger = new Logger(ExplorationService.name);

  constructor(
    private readonly repo: ExplorationRepository,
    private readonly settings: ExplorationSettings,
    private readonly assets: AssetsService,
    private readonly events: EventEmitter2,
  ) {}

  async start(input: StartExplorationInput): Promise<StartedExploration> {
    if (!(await this.settings.isEnabled(input.workspaceId))) {
      throw new ForbiddenError('The exploration engine is not enabled for this workspace');
    }
    const goal = cleanTitle(input.goal);
    if (!(await this.repo.conversationInWorkspace(input.conversationId, input.workspaceId))) {
      throw new NotFoundError('Conversation not found');
    }
    const scope = input.scopeAssetIds
      ? (await this.assetsOfWorkspace(input.workspaceId, input.scopeAssetIds.slice(0, MAX_SCOPE_ASSETS))).found
      : undefined;

    const task = ExplorationTask.start({
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      createdBy: input.createdBy,
      goal,
      scopeAssetIds: scope,
    });
    await this.repo.save(task);
    this.publish(task);
    return { taskId: task.id, goalNodeId: task.goal.id, scopeSize: scope?.length ?? null };
  }

  /** The planner's write: a new direction, anchored to the assets it concerns */
  async dispatchIntent(
    input: NodeInput & { parentIds?: string[] },
  ): Promise<DispatchedIntent> {
    const content = cleanContent(input);
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      const added = task.addIntent('planner', { ...content, parentIds: input.parentIds ?? [] });
      const anchored = await this.anchorsFor(task, added.id, input.assetIds);
      return {
        result: {
          intent: { id: added.id, title: added.title, version: added.version ?? 1 },
          lineageFallback: added.lineageFallback,
          ...anchored.report,
        },
        anchors: anchored.anchors,
      };
    });
  }

  /** The compare-and-set claim; null means another worker won or the task ended */
  async claimIntent(input: {
    workspaceId: string;
    taskId: string;
    intentId: string;
    expectedVersion: number;
    claimedBy: string;
  }): Promise<ClaimedIntent | null> {
    const claimed = await this.repo.claimIntent(input);
    if (!claimed) return null;
    this.emit('IntentClaimed', input.taskId, input.workspaceId, { intentId: claimed.id });
    this.emit('ExplorationGraphChanged', input.taskId, input.workspaceId, { version: claimed.graphVersion });
    return claimed;
  }

  /** A worker's observation, yielded by the intent it holds */
  async addFact(input: NodeInput & { intentId: string }): Promise<RecordedNode> {
    const content = cleanContent(input);
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      const node = task.addFact(input.intentId, content);
      const anchored = await this.anchorsFor(task, node.id, input.assetIds);
      return { result: { node: briefOf(node), ...anchored.report }, anchors: anchored.anchors };
    });
  }

  /** A worker's vulnerability proposal, proven by the intent it holds */
  async addFinding(
    input: NodeInput & { intentId: string; vulnerabilityId?: string },
  ): Promise<RecordedNode> {
    const content = cleanContent(input);
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      const node = task.addFinding(input.intentId, { ...content, vulnerabilityId: input.vulnerabilityId });
      const anchored = await this.anchorsFor(task, node.id, input.assetIds);
      return { result: { node: briefOf(node), ...anchored.report }, anchors: anchored.anchors };
    });
  }

  /** Operator input; kept after the end of the task, but only a running one wakes the planner */
  async addHint(input: Omit<NodeInput, 'assetIds'>): Promise<{ id: string }> {
    const content = cleanContent(input);
    return this.mutate(input.workspaceId, input.taskId, (task) => {
      const node = task.addHint(content);
      return Promise.resolve({ result: { id: node.id } });
    });
  }

  async anchor(input: {
    workspaceId: string;
    taskId: string;
    nodeId: string;
    assetIds: string[];
  }): Promise<AnchorResult> {
    return this.mutate(input.workspaceId, input.taskId, async (task) => {
      if (task.status !== 'running') throw new ConflictError('The exploration has ended');
      if (!task.nodes.some((n) => n.id === input.nodeId)) throw new NotFoundError('Node not found');
      const anchored = await this.anchorsFor(task, input.nodeId, input.assetIds);
      return { result: anchored.report, anchors: anchored.anchors };
    });
  }

  async end(input: {
    workspaceId: string;
    taskId: string;
    status: Exclude<TaskStatus, 'running'>;
    reason: string;
  }): Promise<void> {
    await this.mutate(input.workspaceId, input.taskId, (task) => {
      task.end(input.status, input.reason.slice(0, REASON_MAX_LENGTH));
      return Promise.resolve({ result: undefined });
    });
  }

  /** What the planner reads: counts, coverage, stagnation and the newest nodes within a fixed size */
  async overview(workspaceId: string, taskId: string): Promise<ExplorationOverview> {
    const task = await this.loadTask(workspaceId, taskId);
    const [{ anchoredAssets }, totalAssets] = await Promise.all([
      this.repo.coverage(task.id),
      this.assetsInScope(task),
    ]);

    const intents: Record<IntentStatus, number> = { open: 0, claimed: 0, done: 0, failed: 0, cancelled: 0 };
    let facts = 0;
    let findings = 0;
    let hints = 0;
    for (const node of task.nodes) {
      if (node.kind === 'intent' && node.status) intents[node.status] += 1;
      else if (node.kind === 'fact') facts += 1;
      else if (node.kind === 'finding') findings += 1;
      else if (node.kind === 'hint') hints += 1;
    }

    const parents = new Map<string, string[]>();
    for (const edge of task.edges) parents.set(edge.toId, [...(parents.get(edge.toId) ?? []), edge.fromId]);

    const nodes: OverviewNode[] = [];
    let used = 0;
    let truncated = false;
    for (const node of [...task.nodes].reverse()) {
      if (node.kind === 'goal') continue;
      const entry: OverviewNode = {
        id: node.id,
        kind: node.kind,
        title: node.title.slice(0, OVERVIEW_TITLE_CHARS),
        summary: (node.summary ?? '').slice(0, OVERVIEW_SUMMARY_CHARS),
        status: node.status,
        parents: parents.get(node.id) ?? [],
      };
      const size = entry.title.length + entry.summary.length;
      if (used + size > OVERVIEW_MAX_CHARS) {
        truncated = true;
        break;
      }
      used += size;
      nodes.push(entry);
    }

    return {
      taskId: task.id,
      status: task.status,
      endReason: task.endReason,
      goal: task.goal.title,
      graphVersion: task.graphVersion,
      lastPlannedVersion: task.lastPlannedVersion,
      counts: { intents, facts, findings, hints },
      coverage: {
        anchoredAssets,
        totalAssets,
        ratio: totalAssets === 0 ? 0 : Math.min(1, Math.round((anchoredAssets / totalAssets) * 10_000) / 10_000),
      },
      stagnation: detectStagnation(task.nodes),
      nodes,
      truncated,
    };
  }

  /** Sweep for claims with no live worker; the planner wakes once per affected task */
  async requeueStaleIntents(input: RequeueStaleInput): Promise<RequeuedTask[]> {
    const affected = await this.repo.requeueStaleIntents(input);
    for (const task of affected) {
      this.emit('ExplorationGraphChanged', task.taskId, task.workspaceId, { version: task.graphVersion });
    }
    return affected;
  }

  private async loadTask(workspaceId: string, taskId: string): Promise<ExplorationTask> {
    const task = isUUID(taskId) ? await this.repo.load(taskId) : null;
    // Another workspace's task is as absent as a missing one
    if (!task || task.workspaceId !== workspaceId) throw new NotFoundError('Exploration not found');
    return task;
  }

  /**
   * Load, change, save. A save that lost the optimistic race (another write
   * landed in between) reloads and applies the change again; a rule the
   * aggregate refuses is thrown as is.
   */
  private async mutate<T>(
    workspaceId: string,
    taskId: string,
    apply: (task: ExplorationTask) => Promise<{ result: T; anchors?: Anchor[] }>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const task = await this.loadTask(workspaceId, taskId);
      const { result, anchors } = await apply(task);
      try {
        await this.repo.save(task, { anchors });
      } catch (error) {
        if (error instanceof ConflictError && attempt < MAX_WRITE_ATTEMPTS) continue;
        throw error;
      }
      this.publish(task);
      return result;
    }
  }

  private async anchorsFor(
    task: ExplorationTask,
    nodeId: string,
    requested: readonly string[] | undefined,
  ): Promise<{ report: AnchorResult; anchors: Anchor[] }> {
    const ids = requested ?? [];
    const { found } = await this.assetsOfWorkspace(task.workspaceId, ids.slice(0, MAX_ANCHORS_PER_CALL));
    const scope = task.scopeAssetIds;
    const { accepted, rejected } = resolveAnchors(ids, new Set(found), scope ? new Set(scope) : null);
    return {
      report: { anchoredAssetIds: accepted, rejectedAssetIds: rejected },
      anchors: accepted.map((assetId) => ({ nodeId, assetId })),
    };
  }

  /** The requested ids that are assets of the workspace; malformed ids never reach the database */
  private async assetsOfWorkspace(workspaceId: string, ids: readonly string[]): Promise<{ found: string[] }> {
    const valid = [...new Set(ids)].filter((id) => isUUID(id));
    if (valid.length === 0) return { found: [] };
    const rows = await this.assets.assetRepo.find({
      where: { id: In(valid), workspaceId },
      select: { id: true },
    });
    return { found: rows.map((r) => r.id) };
  }

  /** Assets coverage is measured against: the frozen scope, else every enabled asset of the workspace */
  private async assetsInScope(task: ExplorationTask): Promise<number> {
    const scope = task.scopeAssetIds;
    if (scope === null) {
      return this.assets.assetRepo.count({ where: { workspaceId: task.workspaceId, isEnabled: true } });
    }
    if (scope.length === 0) return 0;
    return this.assets.assetRepo.count({ where: { id: In(scope), workspaceId: task.workspaceId } });
  }

  /**
   * Events of the aggregate, after the commit. Several graph changes collapse
   * into one, emitted last so listeners see the specific event first.
   */
  private publish(task: ExplorationTask): void {
    const pulled = task.pullEvents();
    const changes = pulled.filter((e) => e.type === 'ExplorationGraphChanged');
    for (const event of pulled) {
      if (event.type !== 'ExplorationGraphChanged') this.emit(event.type, task.id, task.workspaceId, event.data);
    }
    const last = changes.at(-1);
    if (last) this.emit(last.type, task.id, task.workspaceId, last.data);
  }

  /** A listener must never fail a write that is already committed */
  private emit(
    type: DomainEvent['type'],
    taskId: string,
    workspaceId: string,
    data?: Record<string, unknown>,
  ): void {
    const payload: ExplorationEventPayload = { type, taskId, workspaceId, data };
    try {
      this.events.emit(EXPLORATION_EVENTS[type], payload);
    } catch (error) {
      this.logger.warn(`Listener of ${type} for exploration ${taskId} failed: ${String(error)}`);
    }
  }
}

function briefOf(node: GraphNode): { id: string; kind: NodeKind; title: string } {
  return { id: node.id, kind: node.kind, title: node.title };
}
