/** Limits of one exploration; the planner round after the reserve only summarizes */
export interface ExplorationBudget {
  taskTokens: number;
  taskTurns: number;
  intentTokens: number;
  intentTurns: number;
  /** Tokens kept back for the final summary round */
  summaryReserveTokens: number;
  summaryReserveTurns: number;
  maxPlannerRounds: number;
}

export interface ExplorationUsage {
  tokens?: number;
  turns?: number;
  plannerRounds?: number;
  /** Rounds that ended in an error; the task fails after a few in a row */
  plannerFailures?: number;
}

export const DEFAULT_MAX_WORKERS = 3;

export const DEFAULT_BUDGET: ExplorationBudget = {
  taskTokens: 400_000,
  taskTurns: 60,
  intentTokens: 60_000,
  intentTurns: 15,
  summaryReserveTokens: Math.max(Math.floor(400_000 * 0.05), 20_000),
  summaryReserveTurns: 2,
  maxPlannerRounds: 50,
};
