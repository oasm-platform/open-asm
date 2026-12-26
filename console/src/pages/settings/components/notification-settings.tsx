import { NotificationTypeIcon, notificationTypeName } from '@/components/notifications/notification-type';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Image } from '@/components/ui/image';
import { LogoFrame } from '@/components/ui/logo-frame';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { usePermission } from '@/hooks/usePermission';
import { t as translate, useT } from '@/lib/i18n-dictionary';
import {
  getIntegrationsControllerGetManyIntegrationsQueryKey,
  getNotificationSettingsControllerGetNotificationSettingsQueryKey,
  useNotificationSettingsControllerGetNotificationSettings,
  useNotificationSettingsControllerUpdateNotificationSetting,
  type NotificationSettingDto,
  type NotificationSettingsResponseDto,
  type UpdateNotificationSettingDto,
} from '@/services/apis/gen/queries';
import { getGlobalWorkspaceId } from '@/utils/workspaceState';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { Bell, ChevronDown } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { toast } from 'sonner';
import { apiMessage } from './proxy-utils';

// The key the generated mutation hook registers itself under.
const MUTATION_KEY = ['notificationSettingsControllerUpdateNotificationSetting'];

type UpdateVariables = { data: UpdateNotificationSettingDto };
type SwitchId = Pick<UpdateNotificationSettingDto, 'type' | 'integrationId'>;

const isSameSwitch = (a: SwitchId, b: SwitchId) =>
  a.type === b.type && a.integrationId === b.integrationId;

function readSwitch(settings: NotificationSettingsResponseDto | undefined, id: SwitchId) {
  const item = settings?.data.find((entry) => entry.type === id.type);
  if (!id.integrationId) return item?.inApp;
  return item?.integrations.find((integration) => integration.id === id.integrationId)?.enabled;
}

/** Changes one switch only, so it never undoes a change made to another one. */
function writeSwitch(
  settings: NotificationSettingsResponseDto | undefined,
  { type, integrationId }: SwitchId,
  enabled: boolean,
): NotificationSettingsResponseDto | undefined {
  if (!settings) return settings;
  return {
    data: settings.data.map((item) => {
      if (item.type !== type) return item;
      if (!integrationId) return { ...item, inApp: enabled };
      return {
        ...item,
        integrations: item.integrations.map((integration) =>
          integration.id === integrationId ? { ...integration, enabled } : integration,
        ),
      };
    }),
  };
}

/**
 * Optimistic updates of single switches. A switch takes no new click while its
 * request is in flight, so requests for one switch cannot arrive out of order.
 * The PATCH response holds every switch of the type and is not written to the
 * cache; the list is refetched once no request is left.
 */
function useNotificationSwitches() {
  const queryClient = useQueryClient();
  const queryKey = getNotificationSettingsControllerGetNotificationSettingsQueryKey();

  const { mutate } = useNotificationSettingsControllerUpdateNotificationSetting<
    unknown,
    { workspaceId: string | null; previous: boolean | undefined }
  >({
    mutation: {
      onMutate: async ({ data }) => {
        const workspaceId = getGlobalWorkspaceId();
        // A refetch already on its way would bring back the old value.
        await queryClient.cancelQueries({ queryKey });
        const previous = readSwitch(
          queryClient.getQueryData<NotificationSettingsResponseDto>(queryKey),
          data,
        );
        queryClient.setQueryData<NotificationSettingsResponseDto>(queryKey, (old) =>
          writeSwitch(old, data, data.enabled),
        );
        return { workspaceId, previous };
      },
      onSuccess: (_, { data }) => {
        if (!data.integrationId) return;
        void queryClient.invalidateQueries({
          queryKey: getIntegrationsControllerGetManyIntegrationsQueryKey(),
        });
      },
      // Replaces the app-wide mutation error toast, so there is only one.
      onError: (error, { data }, context) => {
        toast.error(apiMessage(error, translate('settings.notifications.updateFailed')));
        const previous = context?.previous;
        // After a workspace switch the key points at the other workspace's cache.
        if (previous === undefined || context?.workspaceId !== getGlobalWorkspaceId()) return;
        queryClient.setQueryData<NotificationSettingsResponseDto>(queryKey, (old) =>
          writeSwitch(old, data, previous),
        );
      },
      onSettled: () => {
        // This mutation still counts as running here.
        if (queryClient.isMutating({ mutationKey: MUTATION_KEY }) > 1) return;
        void queryClient.invalidateQueries({ queryKey });
      },
    },
  });

  const pending = useMutationState({
    filters: { mutationKey: MUTATION_KEY, status: 'pending' },
    select: (mutation) => (mutation.state.variables as UpdateVariables).data,
  });

  return {
    isPending: (id: SwitchId) => pending.some((data) => isSameSwitch(data, id)),
    toggle: (dto: UpdateNotificationSettingDto) => {
      const inFlight = queryClient.isMutating({
        mutationKey: MUTATION_KEY,
        predicate: (mutation) =>
          isSameSwitch((mutation.state.variables as UpdateVariables).data, dto),
      });
      if (!inFlight) mutate({ data: dto });
    },
  };
}

type Switches = ReturnType<typeof useNotificationSwitches>;

export default function NotificationSettings() {
  const t = useT();
  const { hasPermission } = usePermission();
  const switches = useNotificationSwitches();
  const { data, isError } = useNotificationSettingsControllerGetNotificationSettings();

  if (!data) {
    return isError ? (
      <p className="text-sm text-destructive">{t('settings.notifications.loadFailed')}</p>
    ) : (
      <div data-testid="notifications-skeleton" className="space-y-2">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-12 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  return (
    <ul className="space-y-2">
      {data.data.map((item) => (
        <NotificationRow
          key={item.type}
          item={item}
          switches={switches}
          canWriteIntegrations={hasPermission('integration.write')}
        />
      ))}
    </ul>
  );
}

interface NotificationRowProps {
  item: NotificationSettingDto;
  switches: Switches;
  canWriteIntegrations: boolean;
}

function NotificationRow({ item, switches, canWriteIntegrations }: NotificationRowProps) {
  const t = useT();
  const nameId = useId();
  const hintId = useId();
  const name = notificationTypeName(item.type, t);
  // One logo per app, however many integrations of it there are.
  const apps = [...new Map(item.integrations.map((i) => [i.appType, i])).values()];
  const showHint = item.integrations.length > 0;

  return (
    // One filled card per type, like the notification settings of Facebook
    <li className="overflow-hidden rounded-xl border bg-card-surface text-card-foreground">
      <Collapsible>
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-4 py-3 text-left transition-colors outline-none hover:bg-accent/70 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset">
          <span className="flex min-w-0 items-center gap-2.5">
            <NotificationTypeIcon url={item.icon} />
            <span id={nameId} className="min-w-0 text-sm font-medium break-words">
              {name}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {/* A summary of the closed row: once open, each line shows its own icon */}
            <span className="flex items-center gap-1.5 group-data-[state=open]:hidden">
              {apps.map((app) => (
                <span key={app.appType} data-testid={`app-logo-${app.appType}`}>
                  <AppIcon url={app.icon} />
                </span>
              ))}
              {/* Last, so it lines up across rows with and without integrations */}
              <PushIcon />
            </span>
            <ChevronDown
              className="size-4 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
              aria-hidden
            />
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 px-4 pt-3 pb-4">
          <SwitchLine
            icon={<PushIcon />}
            label={t('settings.notifications.push')}
            labelledBy={nameId}
            checked={item.inApp}
            pending={switches.isPending({ type: item.type })}
            onToggle={(enabled) => switches.toggle({ type: item.type, enabled })}
          />
          {item.integrations.map((integration) => (
            <SwitchLine
              key={integration.id}
              icon={<AppIcon url={integration.icon} />}
              label={integration.name}
              labelledBy={nameId}
              describedBy={showHint ? hintId : undefined}
              checked={integration.enabled}
              disabled={!canWriteIntegrations}
              pending={switches.isPending({ type: item.type, integrationId: integration.id })}
              onToggle={(enabled) =>
                switches.toggle({ type: item.type, enabled, integrationId: integration.id })
              }
            />
          ))}
          {showHint && (
            <p id={hintId} className="text-sm text-muted-foreground">
              {t('settings.notifications.integrationScope')}
              {!canWriteIntegrations && ` ${t('settings.notifications.integrationHint')}`}
            </p>
          )}
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/** The app itself as a channel: a tile of the same size and shape as an app logo. */
function PushIcon() {
  return (
    <span className="flex size-[18px] shrink-0 items-center justify-center rounded-sm bg-primary text-primary-foreground">
      <Bell className="size-3 fill-current" aria-hidden />
    </span>
  );
}

function AppIcon({ url }: { url: string }) {
  return (
    <LogoFrame className="shrink-0 rounded-sm p-0.5">
      <Image url={url} width={14} height={14} />
    </LogoFrame>
  );
}

interface SwitchLineProps {
  icon: ReactNode;
  label: string;
  /** Id of the type name, so that equal labels of open rows stay apart. */
  labelledBy: string;
  describedBy?: string | undefined;
  checked: boolean;
  disabled?: boolean;
  pending: boolean;
  onToggle: (enabled: boolean) => void;
}

function SwitchLine({
  icon,
  label,
  labelledBy,
  describedBy,
  onToggle,
  pending,
  ...props
}: SwitchLineProps) {
  const id = useId();
  const labelId = useId();
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex min-w-0 items-center gap-2.5">
        {icon}
        <label id={labelId} htmlFor={id} className="min-w-0 text-sm break-words">
          {label}
        </label>
      </div>
      <Switch
        id={id}
        aria-labelledby={`${labelledBy} ${labelId}`}
        aria-describedby={describedBy}
        // Not `disabled`: that would drop keyboard focus on every change.
        aria-disabled={pending || undefined}
        className="aria-disabled:opacity-70"
        onCheckedChange={onToggle}
        {...props}
      />
    </div>
  );
}
