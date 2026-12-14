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

export interface ClaimIntentInput {
  workspaceId: string;
  taskId: string;
  intentId: string;
  /** The `version` the caller saw; a claim by anyone else since makes this lose */
  expectedVersion: number;
  claimedBy: string;
}

export interface ClaimedIntent {
  id: string;
  taskId: string;
  title: string;
  claimedBy: string;
  claimedAt: Date;
  attempts: number;
  /** Version of the intent row after the claim */
  version: number;
  /** The task's graphVersion after the claim */
  graphVersion: number;
}

export interface OpenIntent {
  id: string;
  title: string;
  version: number;
}

export interface RequeueStaleInput {
  /** Claims taken before this moment have no live worker behind them */
  claimedBefore: Date;
  /** An intent already claimed this many times fails instead of reopening */
  maxAttempts: number;
}

export interface RequeuedTask {
  taskId: string;
  workspaceId: string;
  graphVersion: number;
  requeued: number;
  failed: number;
}

/** An intent a worker holds, with the subagent run serving it (if the enqueue got that far) */
export interface ClaimedIntentRef {
  taskId: string;
  workspaceId: string;
  intentId: string;
  subagentId: string | null;
  claimedAt: Date;
}

/**
 * Port of the exploration aggregate. The adapter owns concurrency: `save`
 * is an optimistic write on the task's `version`, and `claimIntent` is one
 * compare-and-set statement, so no instance needs a lock.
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

  /** `open -> claimed` in one statement; null when someone else won or the task ended */
  abstract claimIntent(input: ClaimIntentInput): Promise<ClaimedIntent | null>;

  /** The frontier of a task, oldest first */
  abstract listOpenIntents(taskId: string, limit: number): Promise<OpenIntent[]>;

  /** Claimed intents without a live worker go back to `open`, or to `failed` past the attempt limit */
  abstract requeueStaleIntents(input: RequeueStaleInput): Promise<RequeuedTask[]>;

  /** Distinct assets anchored to at least one intent of the task */
  abstract coverage(taskId: string): Promise<{ anchoredAssets: number }>;

  /** The newest task of a conversation, whatever its status */
  abstract latestTaskOfConversation(
    conversationId: string,
  ): Promise<{ taskId: string; workspaceId: string; status: TaskStatus } | null>;

  /** Assets a node is anchored to */
  abstract listAnchoredAssets(nodeId: string): Promise<string[]>;

  /** A task's status without loading its graph; null when it does not exist */
  abstract taskStatus(taskId: string): Promise<TaskStatus | null>;

  /** Every task that still runs, for the boot sweep that wakes their planners */
  abstract listRunningTasks(): Promise<Array<{ taskId: string; workspaceId: string }>>;

  /** Claimed intents of running tasks, oldest claim first, for the sweep that ends the ones whose worker is gone */
  abstract listClaimedIntents(limit: number): Promise<ClaimedIntentRef[]>;

  /** Whether the conversation exists in the workspace */
  abstract conversationInWorkspace(
    conversationId: string,
    workspaceId: string,
  ): Promise<boolean>;
}
