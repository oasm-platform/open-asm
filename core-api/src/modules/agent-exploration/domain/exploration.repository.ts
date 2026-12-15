import type { ExplorationTask } from './exploration-task.aggregate';
import type { TaskStatus } from './node-kind';

/** Links a graph node to an OASM asset */
export interface Anchor {
  nodeId: string;
  assetId: string;
}

export interface SaveOptions {
  /** Written in the same transaction as the graph change */
  anchors?: readonly Anchor[];
}

/** What a run's nodes cover of one asset: how many facts, candidates or findings it anchored there */
export interface AnchorCell {
  assetId: string;
  /** The run that wrote the nodes; null for nodes without one */
  subagentId: string | null;
  kind: 'fact' | 'candidate' | 'finding';
  nodes: number;
}

/**
 * Port of the exploration aggregate. The adapter owns concurrency: `save`
 * is an optimistic write on the task's `version`, so no instance needs a lock.
 */
export abstract class ExplorationRepository {
  /** The task with its whole graph, or null */
  abstract load(taskId: string): Promise<ExplorationTask | null>;

  /**
   * Inserts a new task (`version` 0) or writes the changes of a loaded one.
   * Throws `ConflictError` when the task changed since it was loaded, or when
   * the conversation already has a running exploration.
   */
  abstract save(task: ExplorationTask, options?: SaveOptions): Promise<void>;

  /** Distinct assets anchored to at least one fact, candidate or finding of the task */
  abstract coverage(taskId: string): Promise<{ anchoredAssets: number }>;

  /**
   * Anchors of the task's facts, candidates and findings, counted per asset,
   * run and kind; limited to `assetIds` when given.
   */
  abstract anchorCells(taskId: string, assetIds?: readonly string[]): Promise<AnchorCell[]>;

  /** The newest task of a conversation, whatever its status */
  abstract latestTaskOfConversation(
    conversationId: string,
  ): Promise<{ taskId: string; workspaceId: string; status: TaskStatus } | null>;

  /** Assets a node is anchored to */
  abstract listAnchoredAssets(nodeId: string): Promise<string[]>;

  /** Every task that still runs */
  abstract listRunningTasks(): Promise<Array<{ taskId: string; workspaceId: string; conversationId: string }>>;

  /** Whether the conversation exists in the workspace */
  abstract conversationInWorkspace(
    conversationId: string,
    workspaceId: string,
  ): Promise<boolean>;
}
