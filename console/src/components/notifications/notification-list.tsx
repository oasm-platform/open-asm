import { useT } from '@/lib/i18n-dictionary';
import {
  type NotificationResponseDto,
  NotificationResponseDtoStatus,
  useNotificationsControllerGetNotificationsInfinite,
} from '@/services/apis/gen/queries';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { NotificationItem } from './notification-item';

const PAGE_SIZE = 20;

interface NotificationListProps {
  /** Leaves out what is already read, including items read while it is open. */
  unreadOnly?: boolean;
  onClose?: () => void;
}

export function NotificationList({
  unreadOnly = false,
  onClose,
}: NotificationListProps) {
  const t = useT();
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading } =
    useNotificationsControllerGetNotificationsInfinite(
      unreadOnly ? { limit: PAGE_SIZE, unread: true } : { limit: PAGE_SIZE },
      {
        query: {
          getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
          initialPageParam: undefined,
          // A focus refetch re-walks every loaded cursor at once, so tabbing
          // back to the console would fire N page requests. New notifications
          // already arrive through useNotificationStream.
          refetchOnWindowFocus: false,
          // Marking an item unread in the full list cannot add it to a cached
          // unread list, so that one is fetched again every time it is shown.
          ...(unreadOnly && { gcTime: 0 }),
        },
      },
    );

  // Loads the next page once the end of the list scrolls into view. No root:
  // the observer is clipped by whichever ancestor scrolls (the bell's
  // ScrollArea, or the page itself). Re-observing after each page lands fires
  // again right away if the end is still visible, so a tall screen fills up.
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasNextPage || isFetchingNextPage) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) fetchNextPage();
      },
      { rootMargin: '0px 0px 200px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, data]);

  if (isLoading) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  // Flatten all pages
  const loaded = data?.pages.flatMap((page) => page.data) ?? [];
  const notifications = unreadOnly
    ? loaded.filter(
        ({ status }) => status !== NotificationResponseDtoStatus.read,
      )
    : loaded;

  // With pages left, fall through: the end marker below loads the next one
  if (notifications.length === 0 && !hasNextPage) {
    return (
      <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
        {unreadOnly
          ? t('components.notifications.emptyUnread')
          : t('components.notifications.empty')}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {notifications.map((notification: NotificationResponseDto) => (
        <NotificationItem
          key={notification.id}
          notification={notification}
          onClose={onClose}
        />
      ))}
      <div ref={sentinelRef} aria-hidden />
      {isFetchingNextPage && (
        <div className="flex justify-center p-4">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      )}
    </div>
  );
}
