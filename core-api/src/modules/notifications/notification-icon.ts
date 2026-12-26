import type { NotificationType } from '@/common/enums/enum';

/** Lucide icons in `public/images/notifications/`, one file per type. */
export function notificationIcon(type: NotificationType): string {
  return `/static/images/notifications/${type.toLowerCase()}.svg`;
}
