export type NodeKind = 'goal' | 'fact' | 'candidate' | 'finding' | 'hint';
export type EdgeKind = 'yields' | 'derived_from' | 'proves' | 'verifies';
export type ActorKind = 'worker' | 'operator' | 'system';
/** Only candidates carry a status; every other node has none */
export type CandidateStatus = 'open' | 'confirmed' | 'ruled_out';
export type TaskStatus = 'running' | 'proven' | 'exhausted' | 'stopped' | 'failed';
