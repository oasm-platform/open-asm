import { ConflictError } from '@/common/errors/domain.errors';
import { Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError, type EntityManager } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import {
  ExplorationTask,
  type GraphNode,
} from '../domain/exploration-task.aggregate';
import {
  ExplorationRepository,
  type ClaimedIntent,
  type ClaimedIntentRef,
  type ClaimIntentInput,
  type OpenIntent,
  type RequeuedTask,
  type RequeueStaleInput,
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
  /** Intent id -> the mutable columns, to find the intents that changed */
  intents: Map<string, string>;
}

const edgeKey = (e: { fromId: string; toId: string; kind: string }) =>
  `${e.fromId}|${e.toId}|${e.kind}`;

const intentSignature = (n: GraphNode) =>
  JSON.stringify([n.status, n.claimedBy ?? null, n.claimedAt ?? null, n.subagentId ?? null, n.attempts ?? 0]);

function persistedOf(task: ExplorationTask): Persisted {
  return {
    nodeIds: new Set(task.nodes.map((n) => n.id)),
    edgeKeys: new Set(task.edges.map(edgeKey)),
    intents: new Map(
      task.nodes.filter((n) => n.kind === 'intent').map((n) => [n.id, intentSignature(n)]),
    ),
  };
}

function isRunningConversationViolation(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driver = error.driverError as { code?: string; constraint?: string } | undefined;
  return driver?.code === '23505' && driver.constraint === RUNNING_CONVERSATION_INDEX;
}

/** deadlock_detected / serialization_failure */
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
    const changedIntents: GraphNode[] = [];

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
            lastPlannedVersion: row.lastPlannedVersion,
            plannerTodos: row.plannerTodos as QueryDeepPartialEntity<AgentExplorationTask>['plannerTodos'],
            budget: row.budget,
            usage: row.usage,
            maxWorkers: row.maxWorkers,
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

      for (const node of task.nodes) {
        const signature = before?.intents.get(node.id);
        if (signature === undefined || signature === intentSignature(node)) continue;
        const { claimedBy, claimedAt, subagentId, attempts, status } = nodeToRow(node);
        const result = await manager.update(
          AgentExplorationNode,
          { id: node.id, version: node.version ?? 1 },
          { status, claimedBy, claimedAt, subagentId, attempts, version: () => '"version" + 1' },
        );
        if (!result.affected) throw new ConflictError('The exploration was changed by another request');
        changedIntents.push(node);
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
    for (const node of changedIntents) node.version = (node.version ?? 1) + 1;
    this.persisted.set(task, persistedOf(task));
  }

  /**
   * The task row and its intent rows are locked in different orders by save
   * and by the claim statements, so two writers can deadlock (or fail to
   * serialize): the loser is a lost optimistic write, which callers retry.
   */
  private async lockConflictAsConflict<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isLockConflict(error)) throw new ConflictError('The exploration was changed by another request');
      throw error;
    }
  }

  async claimIntent(input: ClaimIntentInput): Promise<ClaimedIntent | null> {
    try {
      return await this.claimIntentOnce(input);
    } catch (error) {
      // Another writer holds the intent or its task: this claim is lost
      if (isLockConflict(error)) return null;
      throw error;
    }
  }

  private async claimIntentOnce(input: ClaimIntentInput): Promise<ClaimedIntent | null> {
    // One statement: the intent flips only while it is open at the version the
    // caller saw and its task still runs; the task's graphVersion and version
    // move with it, so an optimistic save that read the task earlier loses.
    const rows = await this.dataSource.query<
      Array<Omit<ClaimedIntent, 'graphVersion'> & { graphVersion: string }>
    >(
      `WITH claimed AS (
         UPDATE agent_exploration_nodes n
            SET status = 'claimed', "claimedBy" = $4, "claimedAt" = now(),
                attempts = n.attempts + 1, version = n.version + 1
           FROM agent_exploration_tasks t
          WHERE n.id = $2 AND n."taskId" = $1 AND t.id = n."taskId"
            AND t."workspaceId" = $3 AND t.status = 'running'
            AND n.kind = 'intent' AND n.status = 'open' AND n.version = $5
        RETURNING n.id, n."taskId", n.title, n."claimedBy", n."claimedAt", n.attempts, n.version
       ), bumped AS (
         UPDATE agent_exploration_tasks t
            SET "graphVersion" = t."graphVersion" + 1, version = t.version + 1, "updatedAt" = now()
           FROM claimed c
          WHERE t.id = c."taskId"
        RETURNING t."graphVersion"
       )
       SELECT c.*, b."graphVersion" FROM claimed c CROSS JOIN bumped b`,
      [input.taskId, input.intentId, input.workspaceId, input.claimedBy, input.expectedVersion],
    );
    const row = rows[0];
    if (!row) return null;
    return { ...row, graphVersion: Number(row.graphVersion) };
  }

  async listOpenIntents(taskId: string, limit: number): Promise<OpenIntent[]> {
    const rows = await this.dataSource.getRepository(AgentExplorationNode).find({
      where: { taskId, kind: 'intent', status: 'open' },
      order: { createdAt: 'ASC', id: 'ASC' },
      select: { id: true, title: true, version: true },
      take: limit,
    });
    return rows.map(({ id, title, version }) => ({ id, title, version }));
  }

  async requeueStaleIntents(input: RequeueStaleInput): Promise<RequeuedTask[]> {
    try {
      return await this.requeueStaleOnce(input);
    } catch (error) {
      // A concurrent writer holds the rows; the next sweep does it
      if (isLockConflict(error)) return [];
      throw error;
    }
  }

  private async requeueStaleOnce(input: RequeueStaleInput): Promise<RequeuedTask[]> {
    const rows = await this.dataSource.query<
      Array<{
        taskId: string;
        workspaceId: string;
        graphVersion: string;
        requeued: string;
        failed: string;
      }>
    >(
      `WITH stale AS (
         UPDATE agent_exploration_nodes n
            SET status = CASE WHEN n.attempts >= $2 THEN 'failed' ELSE 'open' END,
                "claimedBy" = NULL, "claimedAt" = NULL, "subagentId" = NULL,
                version = n.version + 1
           FROM agent_exploration_tasks t
          WHERE n."taskId" = t.id AND t.status = 'running'
            AND n.kind = 'intent' AND n.status = 'claimed' AND n."claimedAt" < $1
        RETURNING n."taskId", n.status
       ), affected AS (
         SELECT "taskId",
                count(*) FILTER (WHERE status = 'open') AS requeued,
                count(*) FILTER (WHERE status = 'failed') AS failed
           FROM stale GROUP BY "taskId"
       ), bumped AS (
         UPDATE agent_exploration_tasks t
            SET "graphVersion" = t."graphVersion" + 1, version = t.version + 1, "updatedAt" = now()
           FROM affected a
          WHERE t.id = a."taskId"
        RETURNING t.id, t."workspaceId", t."graphVersion"
       )
       SELECT b.id AS "taskId", b."workspaceId", b."graphVersion", a.requeued, a.failed
         FROM bumped b JOIN affected a ON a."taskId" = b.id`,
      [input.claimedBefore, input.maxAttempts],
    );
    return rows.map((r) => ({
      taskId: r.taskId,
      workspaceId: r.workspaceId,
      graphVersion: Number(r.graphVersion),
      requeued: Number(r.requeued),
      failed: Number(r.failed),
    }));
  }

  async coverage(taskId: string): Promise<{ anchoredAssets: number }> {
    const [row] = await this.dataSource.query<Array<{ anchored: string }>>(
      `SELECT count(DISTINCT a."assetId") AS anchored
         FROM agent_exploration_anchors a
         JOIN agent_exploration_nodes n ON n.id = a."nodeId" AND n.kind = 'intent'
        WHERE a."taskId" = $1`,
      [taskId],
    );
    return { anchoredAssets: Number(row?.anchored ?? 0) };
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

  async taskStatus(taskId: string): Promise<TaskStatus | null> {
    const row = await this.dataSource
      .getRepository(AgentExplorationTask)
      .findOne({ where: { id: taskId }, select: { id: true, status: true } });
    return row?.status ?? null;
  }

  async listRunningTasks(): Promise<Array<{ taskId: string; workspaceId: string }>> {
    const rows = await this.dataSource.getRepository(AgentExplorationTask).find({
      where: { status: 'running' },
      select: { id: true, workspaceId: true },
    });
    return rows.map((r) => ({ taskId: r.id, workspaceId: r.workspaceId }));
  }

  async listClaimedIntents(limit: number): Promise<ClaimedIntentRef[]> {
    const rows = await this.dataSource.query<
      Array<{ taskId: string; workspaceId: string; intentId: string; subagentId: string | null; claimedAt: Date }>
    >(
      `SELECT n."taskId", t."workspaceId", n.id AS "intentId", n."subagentId", n."claimedAt"
         FROM agent_exploration_nodes n
         JOIN agent_exploration_tasks t ON t.id = n."taskId"
        WHERE t.status = 'running' AND n.kind = 'intent' AND n.status = 'claimed'
        ORDER BY n."claimedAt" ASC
        LIMIT $1`,
      [limit],
    );
    return rows;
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
