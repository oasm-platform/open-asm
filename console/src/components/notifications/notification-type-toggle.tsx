import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useT } from '@/lib/i18n-dictionary';
import {
  getNotificationSettingsControllerGetNotificationSettingsQueryKey,
  type NotificationSettingsResponseDto,
  type NotificationType,
  useNotificationSettingsControllerGetNotificationSettings,
  useNotificationSettingsControllerUpdateNotificationSetting,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { Bell, BellOff } from 'lucide-react';
import { toast } from 'sonner';
import { notificationTypeName } from './notification-type';

/**
 * Menu item for the same switch as Settings → Notifications → Push
 * notifications. Mounted only while the menu is open, so the settings load on
 * demand; the callbacks sit on the hook because they have to outlive the menu.
 */
export function NotificationTypeToggle({ type }: { type: NotificationType }) {
  const t = useT();
  const queryClient = useQueryClient();
  const { data, isPending } = useNotificationSettingsControllerGetNotificationSettings();
  const enabled = data?.data.find((item) => item.type === type)?.inApp ?? true;

  const { mutate } = useNotificationSettingsControllerUpdateNotificationSetting({
    mutation: {
      onSuccess: (_, { data: change }) => {
        const queryKey = getNotificationSettingsControllerGetNotificationSettingsQueryKey();
        // The menu is closed by now, so nothing refetches until it opens again:
        // without this it would open on the old state.
        queryClient.setQueryData<NotificationSettingsResponseDto>(
          queryKey,
          (old) =>
            old && {
              data: old.data.map((item) =>
                item.type === type ? { ...item, inApp: change.enabled } : item,
              ),
            },
        );
        void queryClient.invalidateQueries({ queryKey });
        const name = notificationTypeName(type, t);
        if (change.enabled) {
          toast.success(t('components.notifications.turnedOn', { name }));
          return;
        }
        toast.success(t('components.notifications.turnedOff', { name }), {
          // The open notification sheet turns pointer events off around it
          className: 'pointer-events-auto',
          action: {
            label: t('components.notifications.undo'),
            onClick: () => mutate({ data: { type, enabled: true } }),
          },
        });
      },
    },
  });

  return (
    <DropdownMenuItem
      disabled={isPending}
      onSelect={() => mutate({ data: { type, enabled: !enabled } })}
    >
      {enabled ? <BellOff className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
      {enabled
        ? t('components.notifications.turnOff')
        : t('components.notifications.turnOn')}
    </DropdownMenuItem>
  );
}
