/** In-process event (EventEmitter2): a subagent run that served an intent has ended */
export const SUBAGENT_ENDED_EVENT = 'agents.subagent.ended';

/**
 * In-process event asking the subagent runner to cancel one run. The
 * exploration code asks through it instead of importing `AgentsSubagentsService`,
 * which would close an import cycle through `agents.tools`.
 */
export const SUBAGENT_CANCEL_EVENT = 'agents.subagent.cancel';

export interface SubagentCancelEvent {
  conversationId: string;
  subagentId: string;
}

export interface SubagentEndedEvent {
  subagentId: string;
  conversationId: string;
  workspaceId: string;
  taskId: string;
  intentId: string;
}
