import type { NotificationType } from '@/common/enums/enum';

/** Per-type delivery choices. A missing or null value means enabled. */
export interface UserNotificationSetting {
  inApp?: boolean | null;
}

/**
 * Stored in `users.settings`. Every level may be missing or null: only an
 * explicit `false` turns something off, so read it through
 * `NotificationConfigService`, never directly.
 */
export interface UserSettings {
  notifications?: Partial<
    Record<NotificationType, UserNotificationSetting | null>
  > | null;
}
