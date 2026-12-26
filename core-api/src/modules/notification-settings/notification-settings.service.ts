import {
  AuditActorType,
  AuditOutcome,
  IntegrationType,
  NotificationType,
} from '@/common/enums/enum';
import { ForbiddenError, InvalidInputError } from '@/common/errors/domain.errors';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { firstMissingPermission } from '@/common/utils/permission-keys.util';
import { Injectable } from '@nestjs/common';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import type { EventEnvelopeData } from '../event-bridge/contracts/event-envelope';
import { EventBridgeService } from '../event-bridge/publishing/event-bridge.service';
import { NotificationConfigService } from '../event-bridge/sinks/notifications/notification-config.service';
import { INTEGRATION_NOTIFICATION_TYPES } from '../integrations/event-lane/integration-delivery';
import { IntegrationsService } from '../integrations/integrations.service';
import { notificationIcon } from '../notifications/notification-icon';
import { UsersService } from '../users/users.service';
import type {
  NotificationIntegrationSettingDto,
  NotificationSettingDto,
  NotificationSettingsResponseDto,
  UpdateNotificationSettingDto,
} from './dto/notification-settings.dto';

/** Who is asking, as resolved by WorkspacePermissionGuard. */
export interface NotificationSettingsCaller {
  userId: string;
  workspaceId: string;
  permissions: string[];
  user?: Pick<RequestWithMetadata['user'], 'name' | 'email'>;
  /** Where the request came from, for the audit log. */
  origin?: Pick<
    EventEnvelopeData,
    'sourceIp' | 'userAgent' | 'requestId' | 'correlationId'
  >;
}

/** Every notification type, in the order the settings page shows them. */
const SETTING_TYPES: readonly NotificationType[] = [
  NotificationType.ASSET_NEW_DETECT,
  NotificationType.NEW_VULNERABILITY_FOUND,
  NotificationType.POTENTIAL_VULNERABILITY_FOUND,
  NotificationType.KEV_VULNERABILITY_ADDED,
  NotificationType.NEW_URL_FOUND,
  NotificationType.SCAN_INCOMPLETE,
  NotificationType.VULNERABILITY_ANALYSIS_COMPLETED,
  NotificationType.REPORT_GENERATED,
  NotificationType.REPORT_FAILED,
  NotificationType.WORKSPACE_INVITATION,
];

/** A notification integration with its stored switches. Never leaves this service. */
type NotificationIntegration = Omit<
  NotificationIntegrationSettingDto,
  'enabled'
> & { config: Record<string, unknown> };

@Injectable()
export class NotificationSettingsService {
  constructor(
    private readonly notificationConfig: NotificationConfigService,
    private readonly integrations: IntegrationsService,
    private readonly users: UsersService,
    private readonly eventBridge: EventBridgeService,
  ) {}

  async getSettings(
    caller: NotificationSettingsCaller,
  ): Promise<NotificationSettingsResponseDto> {
    return { data: await this.settingsOf(caller, SETTING_TYPES) };
  }

  /**
   * Without `integrationId`: the caller's own in-app choice. With it: the
   * switch of that integration for the whole workspace.
   */
  async updateSetting(
    caller: NotificationSettingsCaller,
    dto: UpdateNotificationSettingDto,
  ): Promise<NotificationSettingDto> {
    if (dto.integrationId === undefined || dto.integrationId === null) {
      await this.users.setInAppNotification(
        caller.userId,
        dto.type,
        dto.enabled,
      );
    } else {
      await this.toggleIntegration(caller, dto.integrationId, dto);
    }

    const [setting] = await this.settingsOf(caller, [dto.type]);
    return setting;
  }

  private async toggleIntegration(
    caller: NotificationSettingsCaller,
    integrationId: string,
    { type, enabled }: UpdateNotificationSettingDto,
  ): Promise<void> {
    if (!this.holds(caller, 'integration.write')) {
      throw new ForbiddenError(
        'You do not have permission to perform this action',
      );
    }
    // A type no integration receives has no switch
    if (!INTEGRATION_NOTIFICATION_TYPES.includes(type)) {
      throw new InvalidInputError();
    }

    const { previous } = await this.integrations.setNotificationToggle(
      integrationId,
      caller.workspaceId,
      type,
      enabled,
    );

    // Session users only: the routes are not open to API keys
    const event: EventEnvelopeData = {
      workspaceId: caller.workspaceId,
      actor: {
        id: caller.userId,
        type: AuditActorType.User,
        name: caller.user?.name,
        email: caller.user?.email,
      },
      outcome: AuditOutcome.Success,
      resourceType: 'integration',
      resourceId: integrationId,
      changes: { [type]: { before: previous, after: enabled } },
      ...caller.origin,
    };
    // The switch is already saved, so a failed publish must not fail the call
    await this.eventBridge.publishSafely(
      EVENT_CATALOG.integration.settings.updated,
      event,
      {
        subject: `workspace:${caller.workspaceId}/integration:${integrationId}`,
      },
    );
  }

  private async settingsOf(
    caller: NotificationSettingsCaller,
    types: readonly NotificationType[],
  ): Promise<NotificationSettingDto[]> {
    const [[config], integrations] = await Promise.all([
      this.notificationConfig.getNotificationConfigs([caller.userId]),
      this.notificationIntegrations(caller),
    ]);

    return types.map((type) => ({
      type,
      icon: notificationIcon(type),
      inApp: config?.types[type].inApp ?? true,
      integrations: INTEGRATION_NOTIFICATION_TYPES.includes(type)
        ? integrations.map(({ config: stored, ...integration }) => ({
            ...integration,
            enabled: stored[type] !== false,
          }))
        : [],
    }));
  }

  /** The workspace's notification integrations, oldest first; none without integration.read. */
  private async notificationIntegrations(
    caller: NotificationSettingsCaller,
  ): Promise<NotificationIntegration[]> {
    if (!this.holds(caller, 'integration.read')) return [];

    const rows = await this.integrations.getIntegrationEntitiesByCapability(
      caller.workspaceId,
      IntegrationType.NOTIFICATION,
    );
    return [...rows]
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      )
      .map((row) => ({
        id: row.id,
        name: row.name,
        appType: row.appType,
        icon: this.integrations.getAppIcon(row.appType),
        config: row.config,
      }));
  }

  private holds(
    caller: NotificationSettingsCaller,
    permission: string,
  ): boolean {
    return firstMissingPermission(caller.permissions, [permission]) === null;
  }
}
