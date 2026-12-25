import { EventLane } from '../../consuming/event-lane.decorator';
import { NotificationScope, NotificationStatus, NotificationType } from '@/common/enums/enum';
import { EventBusGroup } from '@/modules/event-bridge/enums/event-bridge.enums';
import { User } from '@/modules/auth/entities/user.entity';
import { NotificationRecipient } from '@/modules/notifications/entities/notification-recipient.entity';
import { Notification } from '@/modules/notifications/entities/notification.entity';
import { RedisService } from '@/services/redis/redis.service';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type { EventSink } from '../../consuming/event-sink';
import { claimEventOnce } from '../../consuming/idempotency';
import type { EventName } from '../../contracts/event-catalog';
import type { ConsumedEvent } from '../../contracts/event-envelope';
import { SUBSCRIPTIONS } from '../../routing/subscriptions';
import { NotificationConfigService } from './notification-config.service';
import { NOTIFICATION_RULES, type NotificationRule } from './notification-rules';

/**
 * Prefix of the per-user pub/sub channels the live event stream
 * (`/events/stream`) listens on: `notification:{userId}`.
 */
export const NOTIFICATION_CHANNEL_PREFIX = 'notification:';

export const notificationChannel = (userId: string): string =>
  `${NOTIFICATION_CHANNEL_PREFIX}${userId}`;

/**
 * Consumer group `notifications`: turns domain events into in-app notification
 * rows and SSE pushes. WHICH events notify whom lives in
 * `notification-rules.ts`; this class only executes the rules.
 *
 *  - producers do not know who is notified, only WHAT happened — the recipient
 *    lookup happens here;
 *  - idempotency is on the CloudEvents `id` via a Redis marker, because the
 *    `notifications` table has no event-id column.
 *
 * Not exclusive: each notification is an independent row, so two replicas
 * racing is harmless and horizontal scaling is free.
 *
 * Events addressed to specific users that are NOT derivable from a domain
 * event (a workspace invitation) stay on the direct `NotificationsService`
 * path, which reuses {@link deliver} so both routes write identical rows.
 */
@EventLane()
@Injectable()
export class NotificationsSink implements EventSink {
  readonly group = EventBusGroup.Notifications;
  readonly domains = SUBSCRIPTIONS[EventBusGroup.Notifications];

  constructor(
    private readonly redis: RedisService,
    @InjectRepository(Notification)
    private readonly notificationRepo: Repository<Notification>,
    @InjectRepository(NotificationRecipient)
    private readonly recipientRepo: Repository<NotificationRecipient>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly notificationConfig: NotificationConfigService,
  ) {}

  accepts(name: EventName): boolean {
    return name in NOTIFICATION_RULES;
  }

  async handle(name: EventName, event: ConsumedEvent): Promise<void> {
    const rules = NOTIFICATION_RULES[name] ?? [];
    // Several rules of one event usually share the audience; look the
    // workspace members up once per event, not once per rule.
    let members: Promise<string[]> | undefined;

    for (const rule of rules) {
      if (rule.when && !rule.when(event)) {
        continue;
      }

      const audience =
        rule.audience === 'workspace-members'
          ? await (members ??= this.workspaceMembers(event.workspaceId))
          : this.namedRecipient(rule, event);
      // Before the claim: if this lookup fails, the redelivery must still find
      // the event unclaimed.
      const recipients = await this.enabledRecipients(rule.type, audience);
      if (recipients.length === 0) {
        continue;
      }

      // At-least-once ⇒ a redelivery must not duplicate the row. The claim is
      // per (event, notification type) so one event legitimately producing
      // two different notifications still writes both.
      const first = await claimEventOnce(
        this.redis,
        this.group,
        `${event.eventId}:${rule.type}`,
      );
      if (!first) {
        continue;
      }

      await this.write(
        event.workspaceId,
        rule,
        recipients,
        rule.metadata(event),
      );
    }
  }

  /**
   * Fans a notification out to its recipients and pushes it over SSE.
   *
   * Recipients who turned this type off are dropped first; when nobody is left
   * nothing is written or pushed.
   *
   * Reused by the direct (non-event) path so both routes produce byte-identical
   * rows and pushes.
   */
  async deliver(
    workspaceId: string | undefined,
    rule: { type: NotificationType; scope: NotificationScope },
    recipients: string[],
    metadata: Record<string, string>,
    ref?: { name: string; id: string },
  ): Promise<void> {
    // Before any write: a notification nobody receives must not leave a row.
    const userIds = await this.enabledRecipients(rule.type, recipients);
    if (userIds.length === 0) {
      return;
    }
    await this.write(workspaceId, rule, userIds, metadata, ref);
  }

  /** The existing users among `userIds` who did not turn this type off. */
  private async enabledRecipients(
    type: NotificationType,
    userIds: string[],
  ): Promise<string[]> {
    const configs =
      await this.notificationConfig.getNotificationConfigs(userIds);
    return configs
      .filter((config) => config.types[type].inApp)
      .map((config) => config.userId);
  }

  /** Writes the rows and pushes; `userIds` are already filtered. */
  private async write(
    workspaceId: string | undefined,
    rule: { type: NotificationType; scope: NotificationScope },
    userIds: string[],
    metadata: Record<string, string>,
    ref?: { name: string; id: string },
  ): Promise<void> {
    const notification = await this.notificationRepo.save({
      scope: rule.scope,
      type: rule.type,
      workspaceId,
      metadata,
      ...(ref ? { ref: ref.name, refId: ref.id } : {}),
    });

    await this.recipientRepo.save(
      userIds.map((userId) => ({
        notificationId: notification.id,
        userId,
        status: NotificationStatus.SENT,
      })),
    );

    const message = JSON.stringify({
      notificationId: notification.id,
      scope: rule.scope,
      metadata,
      ...(ref ? { ref: ref.name, refId: ref.id } : {}),
    });
    for (const userId of userIds) {
      await this.redis.publisher.publish(notificationChannel(userId), message);
    }
  }

  private namedRecipient(rule: NotificationRule, event: ConsumedEvent): string[] {
    if (rule.audience === 'workspace-members') return [];
    const userId = rule.audience.userId(event);
    return userId ? [userId] : [];
  }

  /**
   * WORKSPACE MEMBERS, resolved here rather than by the producer: a member who
   * joins tomorrow starts receiving notifications without touching a producer.
   * The owner/administrator is included — a workspace with no notified member
   * would leave a scan result invisible.
   */
  private async workspaceMembers(workspaceId: string): Promise<string[]> {
    const members = await this.userRepo
      .createQueryBuilder('user')
      .innerJoin('user.workspaceMembers', 'member')
      .innerJoin('member.workspace', 'workspace')
      .where('workspace.id = :workspaceId', { workspaceId })
      .getMany();
    return members.map((user) => user.id);
  }
}
