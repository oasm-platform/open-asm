import type { ExplorationBudget, ExplorationUsage } from '@/modules/agent-exploration/domain/budget';

export type BudgetPhase =
  /** Plenty left */
  | 'ok'
  /** Only the reserve is left: one summarizing round, then the task ends */
  | 'wrap_up'
  /** The reserve is spent too: the task ends without another round */
  | 'over';

/** Where a task stands against its budget; workers and planner rounds both count */
export function budgetPhase(task: { budget: ExplorationBudget; usage: ExplorationUsage }): BudgetPhase {
  const { budget, usage } = task;
  const tokens = usage.tokens ?? 0;
  const turns = usage.turns ?? 0;
  const rounds = usage.plannerRounds ?? 0;
  if (tokens >= budget.taskTokens || turns >= budget.taskTurns || rounds >= budget.maxPlannerRounds) {
    return 'over';
  }
  if (
    tokens >= budget.taskTokens - budget.summaryReserveTokens ||
    turns >= budget.taskTurns - budget.summaryReserveTurns ||
    rounds >= budget.maxPlannerRounds - 1
  ) {
    return 'wrap_up';
  }
  return 'ok';
}
