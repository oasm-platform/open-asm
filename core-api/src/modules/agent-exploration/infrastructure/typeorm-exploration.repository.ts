import { ConflictError } from '@/common/errors/domain.errors';
import { Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError, type EntityManager } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { ExplorationTask } from '../domain/exploration-task.aggregate';
import {
  ExplorationRepository,
  type AnchorCell,
  type SaveOptions,
} from '../domain/exploration.repository';
import { AgentExplorationEdge } from '../entities/exploration-edge.entity';
import type { TaskStatus } from '../domain/node-kind';
import { AgentExplorationNode } from '../entities/exploration-node.entity';
import { AgentExplorationTask } from '../entities/exploration-task.entity';
import { nodeToRow, taskToRow, toSnapshot } from './exploration.mapper';

/**
 * TypeORM's insert/update typings choke on the free-form jsonb columns
 * (`Record<string, unknown>`); the rows are built from typed columns anyway.
 */
const asValues = <T>(value: unknown) => value as QueryDeepPartialEntity<T>;

const RUNNING_CONVERSATION_INDEX = 'UQ_agent_exploration_tasks_running_conversation';

/** What the database held when the aggregate was loaded or last saved */
interface Persisted {
  nodeIds: Set<string>;
  edgeKeys: Set<string>;
  /** Candidate id -> its status, to find the candidates that were judged */
  candidateStatus: Map<string, string | null>;
}

const edgeKey = (e: { fromId: string; toId: string; kind: string }) =>
  `${e.fromId}|${e.toId}|${e.kind}`;

function persistedOf(task: ExplorationTask): Persisted {
  return {
    nodeIds: new Set(task.nodes.map((n) => n.id)),
    edgeKeys: new Set(task.edges.map(edgeKey)),
    candidateStatus: new Map(
      task.nodes.filter((n) => n.kind === 'candidate').map((n) => [n.id, n.status]),
    ),
  };
}

function isRunningConversationViolation(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driver = error.driverError as { code?: string; constraint?: string } | undefined;
  return driver?.code === '23505' && driver.constraint === RUNNING_CONVERSATION_INDEX;
}

/** deadlock_detected / serialization_failure: two writers of one task raced */
function isLockConflict(error: unknown): boolean {
  const code =
    (error as { code?: string; driverError?: { code?: string } } | null)?.driverError?.code ??
    (error as { code?: string } | null)?.code;
  return code === '40P01' || code === '40001';
}

@Injectable()
export class TypeOrmExplorationRepository extends ExplorationRepository {
  private readonly persisted = new WeakMap<ExplorationTask, Persisted>();

  constructor(private readonly dataSource: DataSource) {
    super();
  }

  async load(taskId: string): Promise<ExplorationTask | null> {
    const row = await this.dataSource
      .getRepository(AgentExplorationTask)
      .findOne({ where: { id: taskId } });
    if (!row) return null;
    const [nodes, edges] = await Promise.all([
      this.dataSource.getRepository(AgentExplorationNode).find({
        where: { taskId },
        order: { createdAt: 'ASC', id: 'ASC' },
      }),
      this.dataSource.getRepository(AgentExplorationEdge).find({ where: { taskId } }),
    ]);
    const task = ExplorationTask.restore(toSnapshot(row, nodes, edges));
    this.persisted.set(task, persistedOf(task));
    return task;
  }

  async save(task: ExplorationTask, options: SaveOptions = {}): Promise<void> {
    const before = this.persisted.get(task);
    const isNew = task.version === 0;
    const nextVersion = isNew ? 1 : task.version + 1;

    await this.lockConflictAsConflict(() => this.dataSource.transaction(async (manager) => {
      if (isNew) {
        await this.insertTask(manager, task);
      } else {
        // Identity columns (id, conversation, workspace, creator) never change
        const row = taskToRow(task);
        const result = await manager.update(
          AgentExplorationTask,
          { id: task.id, version: task.version },
          {
            status: row.status,
            goalNodeId: row.goalNodeId,
            graphVersion: row.graphVersion,
            endReason: row.endReason,
            endedAt: row.endedAt,
            updatedAt: () => 'now()',
            version: () => '"version" + 1',
          },
        );
        if (!result.affected) throw new ConflictError('The exploration was changed by another request');
      }

      const newNodes = task.nodes.filter((n) => !before?.nodeIds.has(n.id));
      if (newNodes.length > 0) await manager.insert(AgentExplorationNode, asValues<AgentExplorationNode>(newNodes.map(nodeToRow)));
      const newEdges = task.edges.filter((e) => !before?.edgeKeys.has(edgeKey(e)));
      if (newEdges.length > 0) {
        await manager.insert(
          AgentExplorationEdge,
          newEdges.map((e) => ({ ...e, taskId: task.id })),
        );
      }

      // The one thing a node does after it is written: a candidate is judged.
      // The task's version above already guards the write, so the node needs none.
      for (const node of task.nodes) {
        if (node.kind !== 'candidate' || !before?.candidateStatus.has(node.id)) continue;
        if (before.candidateStatus.get(node.id) === node.status) continue;
        await manager.update(AgentExplorationNode, { id: node.id }, { status: node.status });
      }

      const anchors = options.anchors ?? [];
      if (anchors.length > 0) {
        await manager.query(
          `INSERT INTO agent_exploration_anchors ("nodeId", "assetId", "taskId")
           SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[])
           ON CONFLICT DO NOTHING`,
          [anchors.map((a) => a.nodeId), anchors.map((a) => a.assetId), anchors.map(() => task.id)],
        );
      }
    }));

    // Only after the commit, so a failed save leaves the aggregate as loaded
    task.version = nextVersion;
    this.persisted.set(task, persistedOf(task));
  }

  /** Two writers that deadlock or fail to serialize: the loser is a lost optimistic write, which callers retry */
  private async lockConflictAsConflict<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isLockConflict(error)) throw new ConflictError('The exploration was changed by another request');
      throw error;
    }
  }

  async coverage(taskId: string): Promise<{ anchoredAssets: number }> {
    const [row] = await this.dataSource.query<Array<{ anchored: string }>>(
      `SELECT count(DISTINCT a."assetId") AS anchored
         FROM agent_exploration_anchors a
         JOIN agent_exploration_nodes n ON n.id = a."nodeId" AND n.kind IN ('fact', 'candidate', 'finding')
        WHERE a."taskId" = $1`,
      [taskId],
    );
    return { anchoredAssets: Number(row?.anchored ?? 0) };
  }

  async anchorCells(taskId: string, assetIds?: readonly string[]): Promise<AnchorCell[]> {
    const rows = await this.dataSource.query<
      Array<{ assetId: string; subagentId: string | null; kind: AnchorCell['kind']; nodes: string }>
    >(
      `SELECT a."assetId", n."subagentId", n.kind, count(*) AS nodes
         FROM agent_exploration_anchors a
         JOIN agent_exploration_nodes n ON n.id = a."nodeId" AND n.kind IN ('fact', 'candidate', 'finding')
        WHERE a."taskId" = $1 AND ($2::uuid[] IS NULL OR a."assetId" = ANY($2::uuid[]))
        GROUP BY a."assetId", n."subagentId", n.kind`,
      [taskId, assetIds ? [...assetIds] : null],
    );
    return rows.map((r) => ({ ...r, nodes: Number(r.nodes) }));
  }

  async latestTaskOfConversation(
    conversationId: string,
  ): Promise<{ taskId: string; workspaceId: string; status: TaskStatus } | null> {
    const row = await this.dataSource.getRepository(AgentExplorationTask).findOne({
      where: { conversationId },
      order: { startedAt: 'DESC', createdAt: 'DESC' },
      select: { id: true, workspaceId: true, status: true },
    });
    return row ? { taskId: row.id, workspaceId: row.workspaceId, status: row.status } : null;
  }

  async listAnchoredAssets(nodeId: string): Promise<string[]> {
    const rows = await this.dataSource.query<Array<{ assetId: string }>>(
      'SELECT "assetId" FROM agent_exploration_anchors WHERE "nodeId" = $1 ORDER BY "assetId" LIMIT 500',
      [nodeId],
    );
    return rows.map((r) => r.assetId);
  }

  async listRunningTasks(): Promise<Array<{ taskId: string; workspaceId: string; conversationId: string }>> {
    const rows = await this.dataSource.getRepository(AgentExplorationTask).find({
      where: { status: 'running' },
      select: { id: true, workspaceId: true, conversationId: true },
    });
    return rows.map((r) => ({ taskId: r.id, workspaceId: r.workspaceId, conversationId: r.conversationId }));
  }

  async conversationInWorkspace(conversationId: string, workspaceId: string): Promise<boolean> {
    const rows = await this.dataSource.query<unknown[]>(
      'SELECT 1 FROM agent_conversations WHERE id = $1 AND "workspaceId" = $2',
      [conversationId, workspaceId],
    );
    return rows.length > 0;
  }

  private async insertTask(manager: EntityManager, task: ExplorationTask): Promise<void> {
    try {
      await manager.insert(AgentExplorationTask, asValues<AgentExplorationTask>({ ...taskToRow(task), version: 1 }));
    } catch (error) {
      if (isRunningConversationViolation(error)) {
        throw new ConflictError('An exploration is already running in this conversation');
      }
      throw error;
    }
  }
}
