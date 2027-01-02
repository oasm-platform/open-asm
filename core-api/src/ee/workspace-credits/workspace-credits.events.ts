/**
 * Emitted after the commit that posted or rejected requests of a workspace.
 * Debits emit nothing: the caller owns their transaction.
 */
export const WORKSPACE_CREDITS_CHANGED_EVENT = 'workspace.credits.changed';

export interface WorkspaceCreditsChangedEvent {
  workspaceId: string;
}
