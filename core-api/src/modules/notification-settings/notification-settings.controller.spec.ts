import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { NotificationType } from '@/common/enums/enum';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateNotificationSettingDto } from './dto/notification-settings.dto';
import { NotificationSettingsController } from './notification-settings.controller';
import type { NotificationSettingsService } from './notification-settings.service';

// better-auth is ESM; the guard itself has its own spec
jest.mock('@/common/guards/auth.guard', () => ({
  AuthGuard: class AuthGuard {},
}));

/**
 * Run: task api:test:one SPEC=src/modules/notification-settings/notification-settings.controller.spec.ts
 */
describe('NotificationSettingsController', () => {
  let settings: { getSettings: jest.Mock; updateSetting: jest.Mock };
  let controller: NotificationSettingsController;

  const request = (permissions?: string[]) =>
    ({
      user: { id: 'user-1', name: 'Ada', email: 'ada@example.com' },
      permissions,
      requestId: 'req-1',
      socket: { remoteAddress: '203.0.113.7' },
      headers: { 'user-agent': 'Firefox', 'x-correlation-id': 'corr-1' },
    }) as unknown as RequestWithMetadata;

  const expectedCaller = {
    userId: 'user-1',
    workspaceId: 'ws-1',
    permissions: ['integration.read'],
    user: { name: 'Ada', email: 'ada@example.com' },
    origin: {
      sourceIp: '203.0.113.7',
      userAgent: 'Firefox',
      requestId: 'req-1',
      correlationId: 'corr-1',
    },
  };

  beforeEach(() => {
    settings = { getSettings: jest.fn(), updateSetting: jest.fn() };
    controller = new NotificationSettingsController(
      settings as unknown as NotificationSettingsService,
    );
  });

  it('GET passes the caller of the request to the service', async () => {
    await controller.getNotificationSettings(
      request(['integration.read']),
      'ws-1',
    );

    expect(settings.getSettings).toHaveBeenCalledWith(expectedCaller);
  });

  it('PATCH passes the caller and the body to the service', async () => {
    const dto = { type: NotificationType.NEW_URL_FOUND, enabled: false };

    await controller.updateNotificationSetting(
      request(['integration.read']),
      'ws-1',
      dto,
    );

    expect(settings.updateSetting).toHaveBeenCalledWith(expectedCaller, dto);
  });

  it('gives a caller without resolved permissions none', async () => {
    await controller.getNotificationSettings(request(), 'ws-1');

    expect(settings.getSettings).toHaveBeenCalledWith({
      ...expectedCaller,
      permissions: [],
    });
  });

  it.each(['getNotificationSettings', 'updateNotificationSetting'] as const)(
    '%s is open to every workspace member and closed to API keys',
    (handler) => {
      const reflector = new Reflector();
      const target = NotificationSettingsController.prototype[handler];

      expect(reflector.get(WorkspacePermissions, target)).toEqual([]);
      // the service publishes a session user as the actor
      expect(reflector.get(ApiKeyAccess, target)).toBeUndefined();
    },
  );

  it.each([
    [{ type: 'NEW_URL_FOUND', enabled: false }, []],
    [{ type: 'NOPE', enabled: false }, ['type']],
    [{ type: 'NEW_URL_FOUND', enabled: 'false' }, ['enabled']],
    [
      { type: 'NEW_URL_FOUND', enabled: true, integrationId: 'x' },
      ['integrationId'],
    ],
  ])('validates the body %p', async (body, invalid) => {
    const errors = await validate(
      plainToInstance(UpdateNotificationSettingDto, body),
    );

    expect(errors.map((error) => error.property)).toEqual(invalid);
  });
});
