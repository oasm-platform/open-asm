export type NodeKind = 'goal' | 'intent' | 'fact' | 'finding' | 'hint';
export type EdgeKind = 'spawns' | 'yields' | 'derived_from' | 'proves';
export type ActorKind = 'planner' | 'worker' | 'operator' | 'system';
export type IntentStatus = 'open' | 'claimed' | 'done' | 'failed' | 'cancelled';
export type TaskStatus =
  | 'running'
  | 'proven'
  | 'exhausted'
  | 'budget_exhausted'
  | 'stopped'
  | 'failed';
