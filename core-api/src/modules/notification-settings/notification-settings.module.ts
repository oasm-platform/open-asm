import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { UsersModule } from '../users/users.module';
import { NotificationSettingsController } from './notification-settings.controller';
import { NotificationSettingsService } from './notification-settings.service';

/**
 * Settings → Notifications: one view over the user's in-app choices and the
 * workspace's notification integrations.
 *
 * Separate from `NotificationsModule` because it needs `IntegrationsModule`,
 * which would close an import cycle through the modules that import
 * notifications.
 */
@Module({
  imports: [UsersModule, IntegrationsModule],
  controllers: [NotificationSettingsController],
  providers: [NotificationSettingsService],
})
export class NotificationSettingsModule {}
