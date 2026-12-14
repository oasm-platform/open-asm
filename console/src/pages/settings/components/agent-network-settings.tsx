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

export function AgentNetworkSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  // The endpoint reads the workspace from a header, so the key must carry it or a switch shows the previous workspace's value.
  const queryKey = ['/api/workspaces/settings/agents', selectedWorkspaceId];
  const { data, isLoading, isError, refetch } =
    useWorkspacesControllerGetAgentSettings({
      query: { enabled: !!selectedWorkspaceId, queryKey },
    });
  const { mutate: update, isPending } =
    useWorkspacesControllerUpdateAgentSettings();

  // A disabled query is not loading, yet it has nothing to show either.
  if (isLoading || !selectedWorkspaceId) {
    return (
      <div
        data-testid="agent-network-skeleton"
        className="flex items-center justify-between gap-4"
      >
        <Skeleton className="h-12 w-[320px]" />
        <Skeleton className="h-8 w-[70px]" />
      </div>
    );
  }

  // An unknown value must not render as "off" and be toggled from there.
  const unavailable = isError || !data;

  const onChange = (httpLogTlsIntercept: boolean) =>
    update(
      { data: { httpLogTlsIntercept } },
      {
        onSuccess: () => {
          // Keep the other settings of the same payload (explorationEngine)
          queryClient.setQueryData<WorkspaceAgentSettingsDto | undefined>(
            queryKey,
            (previous) =>
              previous && { ...previous, httpLogTlsIntercept },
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
          <Label htmlFor="httpLogTlsIntercept" className="cursor-pointer font-bold">
            {t('settings.agentNetwork.tlsIntercept.label')}
          </Label>
          <p
            id="httpLogTlsIntercept-description"
            className="text-sm text-muted-foreground"
          >
            {t('settings.agentNetwork.tlsIntercept.description')}
          </p>
        </div>
        <Switch
          id="httpLogTlsIntercept"
          aria-describedby="httpLogTlsIntercept-description"
          disabled={isPending || unavailable}
          checked={Boolean(data?.httpLogTlsIntercept)}
          onCheckedChange={onChange}
        />
      </div>
      {unavailable && (
        <p className="text-sm text-destructive">
          {t('settings.agentNetwork.loadFailed')}
        </p>
      )}
    </div>
  );
}
