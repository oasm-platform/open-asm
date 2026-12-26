import { NotificationScope, NotificationType } from '@/common/enums/enum';
import type { RedisService } from '@/services/redis/redis.service';
import type { Repository } from 'typeorm';
import type { Notification } from '../../../notifications/entities/notification.entity';
import type { NotificationRecipient } from '../../../notifications/entities/notification-recipient.entity';
import type { User } from '../../../auth/entities/user.entity';
import { EventBusGroup } from '@/modules/event-bridge/enums/event-bridge.enums';
import type { StreamEntry } from '@/services/redis/redis.service';
import { StreamConsumer } from '../../consuming/stream-consumer';
import { NotificationConfigService } from './notification-config.service';
import { NotificationsSink } from './notifications.sink';

/**
 * The notifications lane replaces the BullMQ queue, so what matters here is
 * that the BEHAVIOUR survived the move. These cases are the ones that were
 * previously asserted against `NotificationsConsumer.process`, restated as
 * "given this event, these rows and pushes happen".
 *
 * Each test drives one `runOnce()` against a mocked Redis + TypeORM, so the
 * assertions are about the call sequence, not about a running Redis.
 *
 * Run: task api:test:one SPEC=src/modules/event-bridge/sinks/notifications/notifications.sink.spec.ts
 */
describe('NotificationsSink', () => {
  const WORKSPACE = '11111111-1111-4111-8111-111111111111';
  const EVENT_ID = '22222222-2222-4222-8222-222222222222';
  const MEMBER_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
  const MEMBER_2 = 'bbbbbbbb-2222-4222-8222-222222222222';

  let xreadgroup: jest.Mock;
  let xack: jest.Mock;
  let setIfAbsent: jest.Mock;
  let setex: jest.Mock;
  let notificationSave: jest.Mock;
  let recipientSave: jest.Mock;
  let find: jest.Mock;
  let publish: jest.Mock;
  /** `users.settings` per user id; an absent id has a null column. */
  let settingsById: Record<string, unknown>;

  let sink: NotificationsSink;

  let service: StreamConsumer;

  const entry = (
    type: string,
    payload: unknown,
    envelope: { resourceId?: string } = {},
  ): StreamEntry => ({
    id: '1759564000000-0',
    fields: {
      specversion: '1.0',
      type,
      source: 'oasm://core-api',
      id: EVENT_ID,
      time: '2026-10-09T10:00:00.000Z',
      data: JSON.stringify({
        workspaceId: WORKSPACE,
        outcome: 'success',
        payload,
        ...envelope,
      }),
    },
  });

  const MEMBERS = [{ id: MEMBER_1 }, { id: MEMBER_2 }];

  beforeEach(() => {
    xreadgroup = jest.fn().mockResolvedValue([]);
    xack = jest.fn().mockResolvedValue(1);
    setIfAbsent = jest.fn().mockResolvedValue(true);
    setex = jest.fn().mockResolvedValue('OK');
    publish = jest.fn().mockResolvedValue(1);

    notificationSave = jest.fn().mockResolvedValue({ id: 'notif-1' });
    recipientSave = jest.fn().mockResolvedValue([]);
    settingsById = {};
    // Respects the `In(userIds)` filter, like TypeORM does. Honouring it is
    // what makes "addressed to one user only" a real assertion rather than a
    // mock that always hands back the whole workspace.
    find = jest
      .fn()
      .mockImplementation((options: { where: { id: { _value: string[] } } }) =>
        Promise.resolve(
          options.where.id._value.map((id) => ({
            id,
            settings: settingsById[id] ?? null,
          })),
        ),
      );

    const redis = {
      xreadgroup,
      xack,
      setIfAbsent,
      setex,
      // The loop reclaims stalled entries before reading new ones; empty here
      // so each test sees exactly the entries it staged.
      xautoclaim: jest.fn().mockResolvedValue([]),
      xpendingCount: jest.fn().mockResolvedValue(1),
      publisher: { publish },
    } as unknown as RedisService;

    const notificationRepo = { save: notificationSave };
    const recipientRepo = { save: recipientSave };
    const userRepo = {
      find,
      createQueryBuilder: () => ({
        innerJoin: jest.fn().mockReturnThis(),
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(MEMBERS),
      }),
    };

    sink = new NotificationsSink(
      redis,
      notificationRepo as unknown as Repository<Notification>,
      recipientRepo as unknown as Repository<NotificationRecipient>,
      userRepo as unknown as Repository<User>,
      new NotificationConfigService(userRepo as unknown as Repository<User>),
    );
    service = new StreamConsumer(redis, {} as never, sink);
  });

  afterEach(() => service.stop());

  describe('workflow.run.completed', () => {
    it('writes one notification for the new assets', async () => {
      xreadgroup.mockResolvedValue([
        entry('workflow.run.completed', {
          targetValue: 'example.com',
          targetId: 't-1',
          hosts: 3,
          ports: 2,
          services: 1,
          techs: 0,
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.ASSET_NEW_DETECT,
          scope: NotificationScope.GROUP,
          workspaceId: WORKSPACE,
        }),
      );
    });

    it('carries the scan deltas into the i18n arguments', async () => {
      xreadgroup.mockResolvedValue([
        entry('workflow.run.completed', {
          targetValue: 'example.com',
          targetId: 't-1',
          hosts: 3,
          ports: 2,
          services: 1,
          techs: 0,
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            hosts: '3',
            ports: '2',
            targetValue: 'example.com',
          }),
        }),
      );
    });

    it('stays silent on a run that found nothing new', async () => {
      // A rescan of an unchanged target still publishes the run's outcome;
      // only the in-app "new assets" message depends on there being any.
      xreadgroup.mockResolvedValue([
        entry('workflow.run.completed', {
          targetValue: 'scanme.sh',
          targetId: 't-1',
          hosts: 0,
          ports: 0,
          services: 0,
          techs: 0,
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).not.toHaveBeenCalled();
      expect(xack).toHaveBeenCalled();
    });

    it('sends the incomplete-run notice only when the run did NOT finish', async () => {
      // A clean run already reported its new assets; "your scan stopped
      // halfway" after a clean finish is noise.
      xreadgroup.mockResolvedValue([
        entry('workflow.run.completed', {
          targetValue: 'example.com',
          targetId: 't-1',
          hosts: 3,
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.SCAN_INCOMPLETE,
        }),
      );
    });

    it('adds the incomplete-run notice when the run stopped halfway', async () => {
      xreadgroup.mockResolvedValue([
        entry(
          'workflow.run.completed',
          {
            targetValue: 'example.com',
            targetId: 't-1',
            failedSteps: ['step-2'],
          },
          { resourceId: 'run-1' },
        ),
      ]);
      await service.runOnce();

      expect(notificationSave).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.SCAN_INCOMPLETE,
          metadata: expect.objectContaining({
            details: 'step-2 failed',
            runId: 'run-1',
          }),
        }),
      );
    });
  });

  describe('vulnerability.detected', () => {
    it('derives the count from the published records', async () => {
      // The producer publishes the findings, not a summary: counting is the
      // sink's job.
      xreadgroup.mockResolvedValue([
        entry('vulnerability.detected', {
          assetValue: 'a.example',
          assetId: 'as-1',
          targetId: 't-1',
          vulnerabilities: [
            { id: 'v-1', name: 'XSS', severity: 'high' },
            { id: 'v-2', name: 'SQLi', severity: 'critical' },
          ],
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_VULNERABILITY_FOUND,
          metadata: {
            count: '2',
            assetValue: 'a.example',
            targetId: 't-1',
            assetId: 'as-1',
          },
        }),
      );
    });
  });

  it.each([
    [
      'vulnerability.potential.detected',
      { count: 3, assetCount: 1, assetValue: 'a.example', vulnerabilityIds: ['v-1'] },
      NotificationType.POTENTIAL_VULNERABILITY_FOUND,
      { count: '3', assetCount: '1', assetValue: 'a.example' },
    ],
    [
      'vulnerability.kev.added',
      { count: 2, cveIds: ['CVE-2024-1'], vulnerabilityIds: ['v-1', 'v-2'] },
      NotificationType.KEV_VULNERABILITY_ADDED,
      { count: '2', cveCount: '1', cveId: 'CVE-2024-1' },
    ],
  ])('%s becomes one note with its totals', async (name, payload, type, metadata) => {
    xreadgroup.mockResolvedValue([entry(name, payload)]);
    await service.runOnce();
    expect(notificationSave).toHaveBeenCalledWith(expect.objectContaining({ type, metadata }));
  });

  describe('asset.url.discovered', () => {
    it('notifies the workspace once per target with the new URL count', async () => {
      xreadgroup.mockResolvedValue([
        entry('asset.url.discovered', {
          jobHistoryId: 'run-1',
          targetId: 't-1',
          targetValue: 'example.com',
          count: 37,
          urls: ['https://example.com/a'],
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).toHaveBeenCalledTimes(1);
      expect(notificationSave).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NotificationType.NEW_URL_FOUND,
          metadata: {
            count: '37',
            targetValue: 'example.com',
            targetId: 't-1',
          },
        }),
      );
    });
  });

  describe('audience', () => {
    it('resolves recipients from workspace membership, not from the producer', async () => {
      xreadgroup.mockResolvedValue([
        entry('vulnerability.detected', {
          assetValue: 'a.example',
          vulnerabilities: [
            { id: 'v-1', name: 'XSS', severity: 'high' },
            { id: 'v-2', name: 'SQLi', severity: 'critical' },
          ],
        }),
      ]);
      await service.runOnce();

      // The producer only reported a finding; who hears about it is the sink's
      // decision, which is what lets a member who joins tomorrow start
      // receiving notifications with no producer change.
      expect(recipientSave).toHaveBeenCalledWith([
        expect.objectContaining({ userId: MEMBER_1 }),
        expect.objectContaining({ userId: MEMBER_2 }),
      ]);
    });

    it('addresses a single-user analysis to that user only', async () => {
      xreadgroup.mockResolvedValue([
        entry('vulnerability.analysis.completed', {
          userId: MEMBER_1,
          vulnerabilityId: 'v-1',
          vulnerabilityName: 'CVE-2026-1',
        }),
      ]);
      await service.runOnce();

      expect(recipientSave).toHaveBeenCalledWith([
        expect.objectContaining({ userId: MEMBER_1 }),
      ]);
      expect(notificationSave).toHaveBeenCalledWith(
        expect.objectContaining({ scope: NotificationScope.USER }),
      );
    });

    it('skips an actor-addressed event that names no user', async () => {
      xreadgroup.mockResolvedValue([
        entry('vulnerability.analysis.completed', { vulnerabilityId: 'v-1' }),
      ]);
      await service.runOnce();

      expect(notificationSave).not.toHaveBeenCalled();
    });
  });

  describe('opted-out recipients', () => {
    const optOut = (type: NotificationType) => ({
      notifications: { [type]: { inApp: false } },
    });

    const newAssets = () =>
      entry('workflow.run.completed', {
        targetValue: 'example.com',
        targetId: 't-1',
        hosts: 3,
      });

    const pushedChannels = () =>
      publish.mock.calls.map(([channel]) => channel as string);

    const expectNothingDelivered = () => {
      expect(notificationSave).not.toHaveBeenCalled();
      expect(recipientSave).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    };

    it('leaves an opted-out member out of a group notification', async () => {
      settingsById[MEMBER_1] = optOut(NotificationType.ASSET_NEW_DETECT);
      xreadgroup.mockResolvedValue([newAssets()]);
      await service.runOnce();

      expect(recipientSave).toHaveBeenCalledWith([
        expect.objectContaining({ userId: MEMBER_2 }),
      ]);
      expect(pushedChannels()).toEqual([`notification:${MEMBER_2}`]);
    });

    it('saves and pushes nothing when the only recipient opted out', async () => {
      settingsById[MEMBER_1] = optOut(
        NotificationType.VULNERABILITY_ANALYSIS_COMPLETED,
      );
      xreadgroup.mockResolvedValue([
        entry('vulnerability.analysis.completed', {
          userId: MEMBER_1,
          vulnerabilityId: 'v-1',
        }),
      ]);
      await service.runOnce();

      expectNothingDelivered();
      expect(xack).toHaveBeenCalled();
    });

    it('still delivers when only another type is turned off', async () => {
      settingsById[MEMBER_1] = optOut(NotificationType.NEW_URL_FOUND);
      xreadgroup.mockResolvedValue([newAssets()]);
      await service.runOnce();

      expect(pushedChannels()).toEqual([
        `notification:${MEMBER_1}`,
        `notification:${MEMBER_2}`,
      ]);
    });

    it('filters the direct delivery path too', async () => {
      settingsById[MEMBER_1] = optOut(NotificationType.WORKSPACE_INVITATION);
      const rule = {
        type: NotificationType.WORKSPACE_INVITATION,
        scope: NotificationScope.USER,
      };

      await sink.deliver(WORKSPACE, rule, [MEMBER_1, MEMBER_2], {});

      expect(recipientSave).toHaveBeenCalledWith([
        expect.objectContaining({ userId: MEMBER_2 }),
      ]);
      expect(pushedChannels()).toEqual([`notification:${MEMBER_2}`]);
    });

    it('leaves no orphan row when no recipient id exists', async () => {
      find.mockResolvedValue([]);

      await sink.deliver(
        WORKSPACE,
        {
          type: NotificationType.WORKSPACE_INVITATION,
          scope: NotificationScope.USER,
        },
        [MEMBER_1],
        {},
      );

      expectNothingDelivered();
    });
  });

  describe('idempotency', () => {
    it('does not claim the event when the settings lookup fails, so a retry delivers it', async () => {
      find.mockRejectedValueOnce(new Error('db down'));
      const event = {
        eventId: 'evt-retry',
        workspaceId: 'ws-1',
        payload: { targetId: 't-1', targetValue: 'example.com', hosts: 1 },
      };

      await expect(
        sink.handle('workflow.run.completed', event),
      ).rejects.toThrow('db down');
      expect(setIfAbsent).not.toHaveBeenCalled();

      await sink.handle('workflow.run.completed', event);
      expect(notificationSave).toHaveBeenCalledTimes(1);
    });

    it('does not duplicate a redelivered event', async () => {
      setIfAbsent.mockResolvedValue(false);
      xreadgroup.mockResolvedValue([
        entry('workflow.run.completed', {
          targetValue: 'example.com',
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).not.toHaveBeenCalled();
      // Still acked: the event was handled, it just must not act twice.
      expect(xack).toHaveBeenCalled();
    });

    it('writes both notifications one event legitimately produces', async () => {
      // The dedupe key includes the notification type, so the two messages a
      // partial run emits are not collapsed into one.
      xreadgroup.mockResolvedValue([
        entry('workflow.run.completed', {
          targetValue: 'example.com',
          hosts: 3,
          failedSteps: ['step-2'],
        }),
      ]);
      await service.runOnce();

      expect(notificationSave).toHaveBeenCalledTimes(2);
    });
  });

  describe('non-notifying events', () => {
    it.each([
      ['asset.updated', {}],
      ['job.started', {}],
      ['workflow.run.started', {}],
    ])('consumes %s without writing a row', async (type, payload) => {
      xreadgroup.mockResolvedValue([entry(type, payload)]);
      await service.runOnce();

      expect(notificationSave).not.toHaveBeenCalled();
      expect(xack).toHaveBeenCalled();
    });

    it('ignores the notification domain to avoid a self-feeding loop', async () => {
      xreadgroup.mockResolvedValue([entry('notification.sent', {})]);
      await service.runOnce();

      expect(notificationSave).not.toHaveBeenCalled();
      expect(xack).toHaveBeenCalled();
    });
  });

  describe('group identity', () => {
    it('runs on the notifications group', async () => {
      await service.runOnce();
      expect(xreadgroup).toHaveBeenCalledWith(
        expect.any(String),
        EventBusGroup.Notifications,
        expect.any(String),
        expect.any(Number),
        expect.any(Number),
      );
    });
  });
});