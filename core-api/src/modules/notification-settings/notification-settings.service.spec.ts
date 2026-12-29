import { existsSync } from 'fs';
import { join } from 'path';
import { AuditActorType, AuditOutcome, NotificationType } from '@/common/enums/enum';
import {
  ForbiddenError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import type { EventBridgeService } from '../event-bridge/publishing/event-bridge.service';
import type { NotificationConfigService } from '../event-bridge/sinks/notifications/notification-config.service';
import type { Integration } from '../integrations/entities/integration.entity';
import type { IntegrationsService } from '../integrations/integrations.service';
import type { UsersService } from '../users/users.service';
import {
  type NotificationSettingsCaller,
  NotificationSettingsService,
} from './notification-settings.service';

/**
 * Run: task api:test:one SPEC=src/modules/notification-settings/notification-settings.service.spec.ts
 */
describe('NotificationSettingsService', () => {
  const ORDER = [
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

  let config: { getNotificationConfigs: jest.Mock };
  let integrations: {
    getIntegrationEntitiesByCapability: jest.Mock;
    getAppIcon: jest.Mock;
    setNotificationToggle: jest.Mock;
  };
  let users: { setInAppNotification: jest.Mock };
  let eventBridge: { publishSafely: jest.Mock };
  let service: NotificationSettingsService;
  let muted: NotificationType[];

  const caller = (
    overrides: Partial<NotificationSettingsCaller> = {},
  ): NotificationSettingsCaller => ({
    userId: 'user-1',
    workspaceId: 'ws-1',
    permissions: ['integration.write'],
    user: { name: 'Ada', email: 'ada@example.com' },
    origin: { sourceIp: '203.0.113.7', userAgent: 'Firefox' },
    ...overrides,
  });

  const integration = (
    id: string,
    createdAt: string,
    settings: Record<string, unknown> = {},
  ) =>
    ({
      id,
      name: `Slack ${id}`,
      appType: 'slack',
      createdAt: new Date(createdAt),
      config: { webhookUrl: 'iv:ciphertext', ...settings },
    }) as unknown as Integration;

  const itemOf = async (
    type: NotificationType,
    who: NotificationSettingsCaller = caller(),
  ) => (await service.getSettings(who)).data.find((item) => item.type === type);

  beforeEach(() => {
    muted = [];
    config = {
      getNotificationConfigs: jest.fn((userIds: string[]) =>
        Promise.resolve(
          userIds.map((userId) => ({
            userId,
            types: Object.fromEntries(
              Object.values(NotificationType).map((type) => [
                type,
                { inApp: !muted.includes(type) },
              ]),
            ),
          })),
        ),
      ),
    };
    integrations = {
      getIntegrationEntitiesByCapability: jest.fn().mockResolvedValue([]),
      getAppIcon: jest.fn().mockReturnValue('/static/images/integrations/slack.svg'),
      setNotificationToggle: jest.fn().mockResolvedValue({ previous: true }),
    };
    users = { setInAppNotification: jest.fn().mockResolvedValue(undefined) };
    eventBridge = { publishSafely: jest.fn().mockResolvedValue('1-0') };
    service = new NotificationSettingsService(
      config as unknown as NotificationConfigService,
      integrations as unknown as IntegrationsService,
      users as unknown as UsersService,
      eventBridge as unknown as EventBridgeService,
    );
  });

  describe('getSettings', () => {
    it('lists every notification type, in the fixed order', async () => {
      const { data } = await service.getSettings(caller());

      expect(data.map((item) => item.type)).toEqual(ORDER);
      // a new enum value must be added to the list
      expect(data.map((item) => item.type).sort()).toEqual(
        Object.values(NotificationType).sort(),
      );
    });

    it('gives every type an icon that exists in public/', async () => {
      const { data } = await service.getSettings(caller());

      expect(data[0].icon).toBe(
        '/static/images/notifications/asset_new_detect.svg',
      );
      const missing = data
        .map((item) => item.icon.replace('/static/', ''))
        .filter((path) => !existsSync(join(__dirname, '../../../public', path)));
      expect(missing).toEqual([]);
    });

    it("takes inApp from the caller's own notification config", async () => {
      muted = [NotificationType.REPORT_FAILED];

      expect((await itemOf(NotificationType.REPORT_FAILED))?.inApp).toBe(false);
      expect((await itemOf(NotificationType.REPORT_GENERATED))?.inApp).toBe(true);
      expect(config.getNotificationConfigs).toHaveBeenCalledWith(['user-1']);
    });

    it('lists the notification integrations of the workspace, oldest first, without their config', async () => {
      integrations.getIntegrationEntitiesByCapability.mockResolvedValue([
        integration('b', '2026-02-01', {
          [NotificationType.NEW_URL_FOUND]: false,
        }),
        integration('a', '2026-01-01', {
          [NotificationType.NEW_URL_FOUND]: null,
        }),
      ]);

      const item = await itemOf(NotificationType.NEW_URL_FOUND);

      expect(
        integrations.getIntegrationEntitiesByCapability,
      ).toHaveBeenCalledWith('ws-1', 'NOTIFICATION');
      expect(item?.integrations).toStrictEqual([
        {
          id: 'a',
          name: 'Slack a',
          appType: 'slack',
          icon: '/static/images/integrations/slack.svg',
          enabled: true,
        },
        {
          id: 'b',
          name: 'Slack b',
          appType: 'slack',
          icon: '/static/images/integrations/slack.svg',
          enabled: false,
        },
      ]);
    });

    it('lists integrations only for the types an integration can receive', async () => {
      integrations.getIntegrationEntitiesByCapability.mockResolvedValue([
        integration('a', '2026-01-01'),
      ]);

      const { data } = await service.getSettings(caller());

      expect(
        data.filter((item) => item.integrations.length).map((item) => item.type),
      ).toEqual([
        NotificationType.ASSET_NEW_DETECT,
        NotificationType.NEW_VULNERABILITY_FOUND,
        NotificationType.KEV_VULNERABILITY_ADDED,
        NotificationType.NEW_URL_FOUND,
        NotificationType.SCAN_INCOMPLETE,
      ]);
    });

    it('lists integrations to a member holding integration.read', async () => {
      integrations.getIntegrationEntitiesByCapability.mockResolvedValue([
        integration('a', '2026-01-01'),
      ]);

      const item = await itemOf(
        NotificationType.NEW_URL_FOUND,
        caller({ permissions: ['integration.read'] }),
      );

      expect(item?.integrations).toHaveLength(1);
    });

    it('hides integrations from a member without integration.read', async () => {
      integrations.getIntegrationEntitiesByCapability.mockResolvedValue([
        integration('a', '2026-01-01'),
      ]);

      const { data } = await service.getSettings(
        caller({ permissions: ['workspace.read'] }),
      );

      expect(data.every((item) => item.integrations.length === 0)).toBe(true);
      expect(
        integrations.getIntegrationEntitiesByCapability,
      ).not.toHaveBeenCalled();
    });
  });

  describe('updateSetting without integrationId', () => {
    const update = (who = caller({ permissions: [] })) =>
      service.updateSetting(who, {
        type: NotificationType.REPORT_FAILED,
        enabled: false,
      });

    it("updates the caller's own choice and returns the fresh item", async () => {
      users.setInAppNotification.mockImplementation(() => {
        muted = [NotificationType.REPORT_FAILED];
        return Promise.resolve();
      });

      await expect(update()).resolves.toEqual({
        type: NotificationType.REPORT_FAILED,
        icon: '/static/images/notifications/report_failed.svg',
        inApp: false,
        integrations: [],
      });
      expect(users.setInAppNotification).toHaveBeenCalledWith(
        'user-1',
        NotificationType.REPORT_FAILED,
        false,
      );
      expect(integrations.setNotificationToggle).not.toHaveBeenCalled();
      expect(eventBridge.publishSafely).not.toHaveBeenCalled();
    });

    it('propagates NotFoundError from the users service', async () => {
      users.setInAppNotification.mockRejectedValue(new NotFoundError());

      await expect(update()).rejects.toThrow(NotFoundError);
    });
  });

  describe('updateSetting with integrationId', () => {
    const update = (
      who = caller(),
      type = NotificationType.NEW_URL_FOUND,
    ) =>
      service.updateSetting(who, {
        type,
        enabled: false,
        integrationId: 'integration-1',
      });

    it.each([[[]], [['integration.read']]])(
      'forbids a member holding only %p',
      async (permissions) => {
        await expect(update(caller({ permissions }))).rejects.toThrow(
          ForbiddenError,
        );
        expect(integrations.setNotificationToggle).not.toHaveBeenCalled();
        expect(users.setInAppNotification).not.toHaveBeenCalled();
      },
    );

    it('allows the wildcard permission', async () => {
      await update(caller({ permissions: ['*'] }));

      expect(integrations.setNotificationToggle).toHaveBeenCalled();
    });

    it('rejects a type that is never sent to integrations', async () => {
      await expect(
        update(caller(), NotificationType.REPORT_FAILED),
      ).rejects.toThrow(InvalidInputError);
      expect(integrations.setNotificationToggle).not.toHaveBeenCalled();
    });

    it('toggles the integration of the workspace and leaves the own choice alone', async () => {
      await update();

      expect(integrations.setNotificationToggle).toHaveBeenCalledWith(
        'integration-1',
        'ws-1',
        NotificationType.NEW_URL_FOUND,
        false,
      );
      expect(users.setInAppNotification).not.toHaveBeenCalled();
    });

    it('publishes integration.settings.updated with the change and the actor', async () => {
      await update();

      expect(eventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.integration.settings.updated,
        {
          workspaceId: 'ws-1',
          actor: {
            id: 'user-1',
            type: AuditActorType.User,
            name: 'Ada',
            email: 'ada@example.com',
          },
          outcome: AuditOutcome.Success,
          resourceType: 'integration',
          resourceId: 'integration-1',
          changes: {
            [NotificationType.NEW_URL_FOUND]: { before: true, after: false },
          },
          sourceIp: '203.0.113.7',
          userAgent: 'Firefox',
        },
        { subject: 'workspace:ws-1/integration:integration-1' },
      );
    });

    it('publishes nothing when the toggle fails', async () => {
      integrations.setNotificationToggle.mockRejectedValue(new NotFoundError());

      await expect(update()).rejects.toThrow(NotFoundError);
      expect(eventBridge.publishSafely).not.toHaveBeenCalled();
    });

    it('returns the fresh item of the type, as in GET', async () => {
      integrations.getIntegrationEntitiesByCapability.mockResolvedValue([
        integration('integration-1', '2026-01-01', {
          [NotificationType.NEW_URL_FOUND]: false,
        }),
      ]);

      await expect(update()).resolves.toEqual(
        await itemOf(NotificationType.NEW_URL_FOUND),
      );
    });
  });
});
