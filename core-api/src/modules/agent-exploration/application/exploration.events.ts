import type { DomainEvent } from '../domain/exploration-task.aggregate';

/**
 * In-process event names (`@nestjs/event-emitter`, wildcard on), one per
 * domain event. The planner wake-up, SSE and the event bridge listen to these;
 * nothing here crosses a process boundary.
 */
export const EXPLORATION_EVENTS = {
  ExplorationStarted: 'agent-exploration.started',
  ExplorationGraphChanged: 'agent-exploration.graph-changed',
  IntentDispatched: 'agent-exploration.intent-dispatched',
  IntentClaimed: 'agent-exploration.intent-claimed',
  IntentEnded: 'agent-exploration.intent-ended',
  ExplorationEnded: 'agent-exploration.ended',
} as const satisfies Record<DomainEvent['type'], string>;

export interface ExplorationEventPayload {
  type: DomainEvent['type'];
  taskId: string;
  workspaceId: string;
  data?: Record<string, unknown>;
}
