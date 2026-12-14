import type {
  ExplorationTaskSnapshot,
  GraphEdge,
  GraphNode,
  ExplorationTask,
} from '../domain/exploration-task.aggregate';
import type { AgentExplorationEdge } from '../entities/exploration-edge.entity';
import type { AgentExplorationNode } from '../entities/exploration-node.entity';
import type { AgentExplorationTask } from '../entities/exploration-task.entity';

/** Columns of each table, without the relation properties */
export type TaskColumns = Omit<AgentExplorationTask, 'conversation'>;
export type NodeColumns = Omit<AgentExplorationNode, 'task' | 'vulnerability'>;
export type EdgeColumns = Omit<AgentExplorationEdge, 'task' | 'from' | 'to'>;

/** What the aggregate owns; the row's version and timestamps are the repository's */
export type TaskRow = Omit<TaskColumns, 'version' | 'createdAt' | 'updatedAt'>;

export function taskToRow(task: ExplorationTask): TaskRow {
  return {
    id: task.id,
    conversationId: task.conversationId,
    workspaceId: task.workspaceId,
    createdBy: task.createdBy,
    status: task.status,
    goalNodeId: task.goal.id,
    graphVersion: task.graphVersion,
    lastPlannedVersion: task.lastPlannedVersion,
    plannerTodos: task.plannerTodos,
    budget: task.budget,
    usage: task.usage,
    maxWorkers: task.maxWorkers,
    endReason: task.endReason,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
  };
}

export function nodeToRow(node: GraphNode): NodeColumns {
  return {
    id: node.id,
    taskId: node.taskId,
    kind: node.kind,
    title: node.title,
    summary: node.summary ?? '',
    data: node.data ?? {},
    actor: node.actor,
    subagentId: node.subagentId ?? null,
    vulnerabilityId: node.vulnerabilityId ?? null,
    status: node.status,
    claimedBy: node.claimedBy ?? null,
    claimedAt: node.claimedAt ?? null,
    attempts: node.attempts ?? 0,
    version: node.version ?? 1,
    createdAt: node.createdAt ?? new Date(),
  };
}

export function toNode(row: NodeColumns): GraphNode {
  return {
    id: row.id,
    taskId: row.taskId,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    data: row.data,
    actor: row.actor,
    status: row.status,
    subagentId: row.subagentId,
    vulnerabilityId: row.vulnerabilityId ?? undefined,
    claimedBy: row.claimedBy,
    claimedAt: row.claimedAt,
    attempts: row.attempts,
    version: row.version,
    createdAt: row.createdAt,
  };
}

export function toSnapshot(
  task: TaskColumns,
  nodes: readonly NodeColumns[],
  edges: readonly EdgeColumns[],
): ExplorationTaskSnapshot {
  return {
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
    nodes: nodes.map(toNode),
    edges: edges.map(
      (e): GraphEdge => ({ fromId: e.fromId, toId: e.toId, kind: e.kind }),
    ),
  };
}
