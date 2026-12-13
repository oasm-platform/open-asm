import { ConflictError } from '@/common/errors/domain.errors';
import {
  ExplorationTask,
  type ExplorationTaskSnapshot,
} from '../domain/exploration-task.aggregate';
import {
  ExplorationRepository,
  type Anchor,
  type ClaimedIntent,
  type ClaimIntentInput,
  type OpenIntent,
  type RequeuedTask,
  type RequeueStaleInput,
  type SaveOptions,
} from '../domain/exploration.repository';

const snapshotOf = (task: ExplorationTask): ExplorationTaskSnapshot =>
  structuredClone({
    id: task.id,
    conversationId: task.conversationId,
    workspaceId: task.workspaceId,
    createdBy: task.createdBy,
    status: task.status,
    endReason: task.endReason,
    graphVersion: task.graphVersion,
    lastPlannedVersion: task.lastPlannedVersion,
    plannerTodos: task.plannerTodos,
    budget: task.budget,
    usage: task.usage,
    maxWorkers: task.maxWorkers,
    version: task.version,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    nodes: task.nodes,
    edges: task.edges,
  });

/**
 * A stand-in for the TypeORM adapter in specs: the same optimistic version,
 * running-conversation and claim rules, kept in memory. Stored tasks are
 * copies, so a loaded aggregate never aliases the stored one.
 */
export class InMemoryExplorationRepository extends ExplorationRepository {
  readonly tasks = new Map<string, ExplorationTaskSnapshot>();
  readonly anchors: Anchor[] = [];
  /** Conversation id -> workspace id */
  readonly conversations = new Map<string, string>();

  load(taskId: string): Promise<ExplorationTask | null> {
    const snapshot = this.tasks.get(taskId);
    return Promise.resolve(snapshot ? ExplorationTask.restore(structuredClone(snapshot)) : null);
  }

  save(task: ExplorationTask, options: SaveOptions = {}): Promise<void> {
    const stored = this.tasks.get(task.id);
    if (task.version === 0) {
      const clash = [...this.tasks.values()].some(
        (t) => t.conversationId === task.conversationId && t.status === 'running',
      );
      if (clash) {
        return Promise.reject(new ConflictError('An exploration is already running in this conversation'));
      }
    } else if (stored?.version !== task.version) {
      return Promise.reject(new ConflictError('The exploration was changed by another request'));
    }
    task.version += 1;
    this.tasks.set(task.id, snapshotOf(task));
    for (const anchor of options.anchors ?? []) {
      if (!this.anchors.some((a) => a.nodeId === anchor.nodeId && a.assetId === anchor.assetId)) {
        this.anchors.push({ ...anchor });
      }
    }
    return Promise.resolve();
  }

  claimIntent(input: ClaimIntentInput): Promise<ClaimedIntent | null> {
    const task = this.tasks.get(input.taskId);
    const node = task?.nodes.find((n) => n.id === input.intentId);
    if (!task || task.workspaceId !== input.workspaceId || task.status !== 'running') return Promise.resolve(null);
    if (!node || node.kind !== 'intent' || node.status !== 'open' || node.version !== input.expectedVersion) {
      return Promise.resolve(null);
    }
    node.status = 'claimed';
    node.claimedBy = input.claimedBy;
    node.claimedAt = new Date();
    node.attempts = (node.attempts ?? 0) + 1;
    node.version = (node.version ?? 1) + 1;
    task.graphVersion += 1;
    task.version += 1;
    return Promise.resolve({
      id: node.id,
      taskId: task.id,
      title: node.title,
      claimedBy: input.claimedBy,
      claimedAt: node.claimedAt,
      attempts: node.attempts,
      version: node.version,
      graphVersion: task.graphVersion,
    });
  }

  listOpenIntents(taskId: string, limit: number): Promise<OpenIntent[]> {
    const nodes = this.tasks.get(taskId)?.nodes ?? [];
    return Promise.resolve(
      nodes
        .filter((n) => n.kind === 'intent' && n.status === 'open')
        .slice(0, limit)
        .map((n) => ({ id: n.id, title: n.title, version: n.version ?? 1 })),
    );
  }

  requeueStaleIntents(input: RequeueStaleInput): Promise<RequeuedTask[]> {
    const out: RequeuedTask[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== 'running') continue;
      let requeued = 0;
      let failed = 0;
      for (const node of task.nodes) {
        if (node.kind !== 'intent' || node.status !== 'claimed') continue;
        if (!node.claimedAt || node.claimedAt >= input.claimedBefore) continue;
        node.status = (node.attempts ?? 0) >= input.maxAttempts ? 'failed' : 'open';
        node.claimedBy = null;
        node.claimedAt = null;
        node.version = (node.version ?? 1) + 1;
        if (node.status === 'open') requeued += 1;
        else failed += 1;
      }
      if (requeued + failed === 0) continue;
      task.graphVersion += 1;
      task.version += 1;
      out.push({ taskId: task.id, workspaceId: task.workspaceId, graphVersion: task.graphVersion, requeued, failed });
    }
    return Promise.resolve(out);
  }

  coverage(taskId: string): Promise<{ anchoredAssets: number }> {
    const intents = new Set(
      (this.tasks.get(taskId)?.nodes ?? []).filter((n) => n.kind === 'intent').map((n) => n.id),
    );
    const assets = new Set(this.anchors.filter((a) => intents.has(a.nodeId)).map((a) => a.assetId));
    return Promise.resolve({ anchoredAssets: assets.size });
  }

  conversationInWorkspace(conversationId: string, workspaceId: string): Promise<boolean> {
    return Promise.resolve(this.conversations.get(conversationId) === workspaceId);
  }
}
