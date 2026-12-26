import { NotificationType } from '@/common/enums/enum';
import { In, type Repository } from 'typeorm';
import type { User } from '../../../auth/entities/user.entity';
import { NotificationConfigService } from './notification-config.service';

/**
 * Run: task api:test:one SPEC=src/modules/event-bridge/sinks/notifications/notification-config.service.spec.ts
 */
describe('NotificationConfigService', () => {
  const USER_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
  const USER_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  const UNKNOWN = 'cccccccc-3333-4333-8333-333333333333';

  const allTypes = (inApp: boolean) =>
    Object.fromEntries(
      Object.values(NotificationType).map((type) => [type, { inApp }]),
    );

  let find: jest.Mock;
  let service: NotificationConfigService;

  beforeEach(() => {
    find = jest.fn().mockResolvedValue([]);
    service = new NotificationConfigService({
      find,
    } as unknown as Repository<User>);
  });

  const resolve = async (settings: unknown) => {
    find.mockResolvedValue([{ id: USER_1, settings }]);
    const [config] = await service.getNotificationConfigs([USER_1]);
    return config.types;
  };

  it('does not query for an empty list', async () => {
    await expect(service.getNotificationConfigs([])).resolves.toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('reads id and the hidden settings column in a single query', async () => {
    await service.getNotificationConfigs([USER_1, USER_2, USER_1]);

    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith({
      select: { id: true, settings: true },
      where: { id: In([USER_1, USER_2]) },
    });
  });

  it('keeps the input order, collapses duplicates and omits unknown ids', async () => {
    find.mockResolvedValue([
      { id: USER_1, settings: null },
      { id: USER_2, settings: null },
    ]);

    const configs = await service.getNotificationConfigs([
      USER_2,
      UNKNOWN,
      USER_1,
      USER_2,
    ]);

    expect(configs.map((config) => config.userId)).toEqual([USER_2, USER_1]);
  });

  it.each([
    ['null settings', null],
    ['empty settings', {}],
    ['null notifications', { notifications: null }],
    ['a null type entry', { notifications: { ASSET_NEW_DETECT: null } }],
    ['a missing inApp', { notifications: { ASSET_NEW_DETECT: {} } }],
    ['a null inApp', { notifications: { ASSET_NEW_DETECT: { inApp: null } } }],
    ['inApp true', { notifications: { ASSET_NEW_DETECT: { inApp: true } } }],
    ['settings as a string', 'off'],
    ['notifications as a string', { notifications: 'off' }],
    ['a type entry as a boolean', { notifications: { ASSET_NEW_DETECT: false } }],
    [
      'inApp as a string',
      { notifications: { ASSET_NEW_DETECT: { inApp: 'false' } } },
    ],
  ])('treats %s as enabled for every type', async (_label, settings) => {
    await expect(resolve(settings)).resolves.toEqual(allTypes(true));
  });

  it('disables only the type set to an explicit false', async () => {
    await expect(
      resolve({ notifications: { ASSET_NEW_DETECT: { inApp: false } } }),
    ).resolves.toEqual({
      ...allTypes(true),
      [NotificationType.ASSET_NEW_DETECT]: { inApp: false },
    });
  });
});
