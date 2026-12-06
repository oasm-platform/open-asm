import { useWorkspaceSelector } from '@/hooks/useWorkspaceSelector';
import type { WorkspaceResponseDto } from '@/services/apis/gen/queries';

/** What the console needs to know about a ban on the selected workspace. */
export interface WorkspaceBan {
  isBanned: boolean;
  /** Why; null when not banned. */
  reason: string | null;
  /** The day the ban ends (YYYY-MM-DD, UTC midnight); null when permanent or not banned. */
  expiresAt: string | null;
  workspaceId: string | null;
}

type BanFields = Pick<
  WorkspaceResponseDto,
  'id' | 'isBanned' | 'banReason' | 'banExpires'
>;

/**
 * The ban of one workspace row of `GET /workspaces`. The server already
 * applied the expiry rule, so `isBanned` is the whole truth: the date is only
 * for display.
 */
export function getWorkspaceBan(workspace?: BanFields | null): WorkspaceBan {
  const isBanned = workspace?.isBanned === true;
  return {
    isBanned,
    reason: isBanned ? (workspace?.banReason ?? null) : null,
    expiresAt: isBanned ? (workspace?.banExpires ?? null) : null,
    workspaceId: workspace?.id ?? null,
  };
}

/** The ban of the workspace this tab has selected. */
export function useWorkspaceBan(): WorkspaceBan {
  const { workspaces, selectedWorkspace } = useWorkspaceSelector();
  return getWorkspaceBan(workspaces.find((ws) => ws.id === selectedWorkspace));
}
