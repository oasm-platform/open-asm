import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import { useT } from '@/lib/i18n-dictionary';
import {
  useWorkspacesControllerGetAgentSettings,
  useWorkspacesControllerUpdateAgentSettings,
  type WorkspaceAgentSettingsDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

/** The workspace switch of the exploration engine (`workspaces.settings.agents.explorationEngine`) */
export function AgentExplorationSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  // Same key as the HTTPS interception switch: one request serves both. The
  // endpoint reads the workspace from a header, so the key must carry it.
  const queryKey = ['/api/workspaces/settings/agents', selectedWorkspaceId];
  const { data, isLoading, isError, refetch } =
    useWorkspacesControllerGetAgentSettings({
      query: { enabled: !!selectedWorkspaceId, queryKey },
    });
  const { mutate: update, isPending } =
    useWorkspacesControllerUpdateAgentSettings();

  if (isLoading || !selectedWorkspaceId) {
    return (
      <div
        data-testid="agent-exploration-skeleton"
        className="flex items-center justify-between gap-4"
      >
        <Skeleton className="h-12 w-[320px]" />
        <Skeleton className="h-8 w-[70px]" />
      </div>
    );
  }

  // An unknown value must not render as "off" and be toggled from there.
  const unavailable = isError || !data;

  const onChange = (explorationEngine: boolean) =>
    update(
      { data: { explorationEngine } },
      {
        onSuccess: () => {
          queryClient.setQueryData<WorkspaceAgentSettingsDto | undefined>(
            queryKey,
            (previous) => previous && { ...previous, explorationEngine },
          );
          return refetch();
        },
        onError: () => toast.error(t('settings.workspace.updateFailed')),
      },
    );

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col items-start gap-1">
          <Label htmlFor="explorationEngine" className="cursor-pointer font-bold">
            {t('settings.agentExploration.label')}
          </Label>
          <p
            id="explorationEngine-description"
            className="text-sm text-muted-foreground"
          >
            {t('settings.agentExploration.description')}
          </p>
        </div>
        <Switch
          id="explorationEngine"
          aria-describedby="explorationEngine-description"
          disabled={isPending || unavailable}
          checked={Boolean(data?.explorationEngine)}
          onCheckedChange={onChange}
        />
      </div>
      {unavailable && (
        <p className="text-sm text-destructive">
          {t('settings.agentExploration.loadFailed')}
        </p>
      )}
    </div>
  );
}
