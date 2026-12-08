import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import { useT } from '@/lib/i18n-dictionary';
import {
  type UpdateWorkspaceAgentSettingsDto,
  useWorkspacesControllerGetAgentSettings,
  useWorkspacesControllerUpdateAgentSettings,
  type WorkspaceAgentSettingsDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AgentEgressHeaders } from './agent-egress-headers';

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

  const save = (patch: UpdateWorkspaceAgentSettingsDto, onSaved?: () => void) =>
    update(
      { data: patch },
      {
        onSuccess: () => {
          // Merge: the PATCH leaves the other settings as they are.
          queryClient.setQueryData<WorkspaceAgentSettingsDto>(queryKey, (prev) =>
            prev ? { ...prev, ...patch } : prev,
          );
          onSaved?.();
          return refetch();
        },
        onError: () => toast.error(t('settings.workspace.updateFailed')),
      },
    );
  const onChange = (httpLogTlsIntercept: boolean) => save({ httpLogTlsIntercept });
  const egressHeaders = data?.egressHeaders ?? [];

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
      <AgentEgressHeaders
        // Remount on a workspace switch or a saved change: edits start over
        // from what is stored.
        key={`${selectedWorkspaceId}:${JSON.stringify(egressHeaders)}`}
        headers={egressHeaders}
        disabled={unavailable}
        isPending={isPending}
        onSave={(headers) =>
          save({ egressHeaders: headers }, () =>
            toast.success(t('settings.agentNetwork.headers.saved')),
          )
        }
      />
    </div>
  );
}
