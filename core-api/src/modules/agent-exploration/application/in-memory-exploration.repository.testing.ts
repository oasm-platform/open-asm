import { ConflictError } from '@/common/errors/domain.errors';
import {
  ExplorationTask,
  type ExplorationTaskSnapshot,
} from '../domain/exploration-task.aggregate';
import type { TaskStatus } from '../domain/node-kind';
import {
  ExplorationRepository,
  type Anchor,
  type AnchorCell,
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
    version: task.version,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    nodes: task.nodes,
    edges: task.edges,
  });

const ANCHORED_KINDS = new Set(['fact', 'candidate', 'finding']);

/**
 * A stand-in for the TypeORM adapter in specs: the same optimistic version and
 * running-conversation rules, kept in memory. Stored tasks are copies, so a
 * loaded aggregate never aliases the stored one.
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

  coverage(taskId: string): Promise<{ anchoredAssets: number }> {
    const cells = this.cellsOf(taskId);
    return Promise.resolve({ anchoredAssets: new Set(cells.map((c) => c.assetId)).size });
  }

  anchorCells(taskId: string, assetIds?: readonly string[]): Promise<AnchorCell[]> {
    const wanted = assetIds ? new Set(assetIds) : null;
    return Promise.resolve(this.cellsOf(taskId).filter((c) => !wanted || wanted.has(c.assetId)));
  }

  latestTaskOfConversation(
    conversationId: string,
  ): Promise<{ taskId: string; workspaceId: string; status: TaskStatus } | null> {
    const tasks = [...this.tasks.values()].filter((t) => t.conversationId === conversationId);
    // Insertion order breaks a tie between tasks started in the same millisecond
    const latest = tasks.reduce<ExplorationTaskSnapshot | null>(
      (best, t) => (!best || t.startedAt.getTime() >= best.startedAt.getTime() ? t : best),
      null,
    );
    return Promise.resolve(
      latest ? { taskId: latest.id, workspaceId: latest.workspaceId, status: latest.status } : null,
    );
  }

  listAnchoredAssets(nodeId: string): Promise<string[]> {
    return Promise.resolve(this.anchors.filter((a) => a.nodeId === nodeId).map((a) => a.assetId));
  }

  listRunningTasks(): Promise<Array<{ taskId: string; workspaceId: string; conversationId: string }>> {
    return Promise.resolve(
      [...this.tasks.values()]
        .filter((t) => t.status === 'running')
        .map((t) => ({ taskId: t.id, workspaceId: t.workspaceId, conversationId: t.conversationId })),
    );
  }

  conversationInWorkspace(conversationId: string, workspaceId: string): Promise<boolean> {
    return Promise.resolve(this.conversations.get(conversationId) === workspaceId);
  }

  private cellsOf(taskId: string): AnchorCell[] {
    const nodes = new Map((this.tasks.get(taskId)?.nodes ?? []).map((n) => [n.id, n]));
    const cells = new Map<string, AnchorCell>();
    for (const anchor of this.anchors) {
      const node = nodes.get(anchor.nodeId);
      if (!node || !ANCHORED_KINDS.has(node.kind)) continue;
      const subagentId = node.subagentId ?? null;
      const key = `${anchor.assetId}|${subagentId}|${node.kind}`;
      const cell = cells.get(key) ?? {
        assetId: anchor.assetId,
        subagentId,
        kind: node.kind as AnchorCell['kind'],
        nodes: 0,
      };
      cell.nodes += 1;
      cells.set(key, cell);
    }
    return [...cells.values()];
  }
}
