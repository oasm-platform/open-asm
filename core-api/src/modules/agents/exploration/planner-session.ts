/**
 * State of one planner round, shared by the processor and the planner's
 * tools. It lives only for the round: what must outlive it is written to the
 * task (todos, usage, `lastPlannedVersion`).
 */
export interface PlannerSession {
  taskId: string;
  workspaceId: string;
  /** The budget reserve is all that is left: the planner may only summarize */
  wrapUp: boolean;
  /** Graph changes the planner caused itself; they are not news to it */
  ownBumps: number;
  /** Intents dispatched this round */
  dispatched: number;
  /** The goal was proven this round, so the task has ended */
  proven: boolean;
}

export function newPlannerSession(taskId: string, workspaceId: string, wrapUp: boolean): PlannerSession {
  return { taskId, workspaceId, wrapUp, ownBumps: 0, dispatched: 0, proven: false };
}
