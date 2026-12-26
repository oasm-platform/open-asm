import { fromNow } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { getGlobalWorkspaceId } from '@/utils/workspaceState';
import {
  getNotificationsControllerGetUnreadCountQueryKey,
  type NotificationResponseDto,
  NotificationResponseDtoStatus,
  useNotificationsControllerDeleteNotification,
  useNotificationsControllerMarkAsRead,
  useNotificationsControllerMarkAsUnread,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCheck, Mail, MoreVertical, Trash2 } from 'lucide-react';
import { memo, useCallback } from 'react';
import { Link } from '@tanstack/react-router';
import { patchNotificationPages } from './notification-cache';
import { NotificationTypeIcon } from './notification-type';
import { NotificationTypeToggle } from './notification-type-toggle';
import { splitNotificationUrl } from './notification-url';


interface NotificationItemProps {
  notification: NotificationResponseDto;
  onClick?: () => void;
  onClose?: () => void;
}

export const NotificationItem = memo(function NotificationItem({
  notification,
  onClick,
  onClose,
}: NotificationItemProps) {
  const t = useT();
  const queryClient = useQueryClient();
  // Reading a not-yet-seen ('sent') item changes the badge, so that one count
  // request is still needed. The paginated list is patched in place instead.
  const patchPages = useCallback(
    (update: (data: NotificationResponseDto[]) => NotificationResponseDto[]) => {
      patchNotificationPages(queryClient, update);
      queryClient.invalidateQueries({
        queryKey: getNotificationsControllerGetUnreadCountQueryKey(),
      });
    },
    [queryClient],
  );

  const markAsRead = useNotificationsControllerMarkAsRead({
    mutation: {
      onSuccess: (_data, { id }) =>
        patchPages((notifications) =>
          notifications.map((notification) =>
            notification.id === id
              ? { ...notification, status: NotificationResponseDtoStatus.read }
              : notification,
          ),
        ),
    },
  });
  const markAsUnread = useNotificationsControllerMarkAsUnread({
    mutation: {
      onSuccess: (_data, { id }) =>
        patchPages((notifications) =>
          notifications.map((notification) =>
            notification.id === id
              ? {
                  ...notification,
                  status: NotificationResponseDtoStatus.unread,
                }
              : notification,
          ),
        ),
    },
  });

  const deleteNotification = useNotificationsControllerDeleteNotification({
    mutation: {
      onSuccess: (_data, { id }) => {
        patchPages((notifications) =>
          notifications.filter((notification) => notification.id !== id),
        );
        onClose?.();
      },
    },
  });

  // `sent` (not yet seen) and `unread` (seen in the bell) both mean the user
  // has not read it. The list can load before opening the bell flips `sent`
  // to `unread`, and the full page never flips it at all.
  const isUnread = notification.status !== NotificationResponseDtoStatus.read;

  const { to, search } = splitNotificationUrl(notification.url);

  const handleClick = useCallback(() => {
    if (isUnread) {
      markAsRead.mutate({ id: notification.id });
    }
    onClose?.();
    onClick?.();
  }, [isUnread, notification.id, markAsRead, onClick, onClose]);

  const handleToggleRead = useCallback(() => {
    (isUnread ? markAsRead : markAsUnread).mutate({ id: notification.id });
  }, [isUnread, notification.id, markAsRead, markAsUnread]);

  const handleDelete = useCallback(() => {
    deleteNotification.mutate({ id: notification.id });
  }, [notification.id, deleteNotification]);

  return (
    <div
      className={cn(
        'flex items-start gap-4 p-4 transition-colors hover:bg-muted/50',
        isUnread ? 'bg-muted/30' : 'bg-background',
      )}
    >
      <Link
        to={to}
        search={search}
        onClick={handleClick}
        className="flex min-w-0 flex-1 items-start gap-3"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
          <NotificationTypeIcon
            url={notification.icon}
            className={cn('size-4', isUnread && 'bg-primary')}
          />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p
            className={cn(
              'text-sm leading-none font-medium',
              isUnread
                ? 'font-semibold text-foreground'
                : 'text-muted-foreground',
            )}
          >
            {notification.message || t('components.notifications.new')}
          </p>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{fromNow(notification.createdAt)}</span>
            {notification.status === NotificationResponseDtoStatus.read && (
              <CheckCheck className="h-3 w-3" />
            )}
          </div>
        </div>
      </Link>
      <div className="flex items-center gap-2">
        {isUnread && <div className="h-2 w-2 rounded-full bg-primary" />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={(e) => e.stopPropagation()}
            >
              <MoreVertical className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={handleToggleRead}>
              {isUnread ? (
                <CheckCheck className="h-4 w-4" />
              ) : (
                <Mail className="h-4 w-4" />
              )}
              {isUnread
                ? t('components.notifications.markRead')
                : t('components.notifications.markUnread')}
            </DropdownMenuItem>
            {/* The settings routes need a workspace */}
            {getGlobalWorkspaceId() && (
              <NotificationTypeToggle type={notification.type} />
            )}
            <ConfirmDialog
              title={t('components.notifications.deleteTitle')}
              description={t('components.notifications.deleteDescription')}
              onConfirm={handleDelete}
              confirmText={t('common.delete')}
              trigger={
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={(e) => e.preventDefault()}
                >
                  <Trash2 className="h-4 w-4" />
                  {t('common.delete')}
                </DropdownMenuItem>
              }
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
});
