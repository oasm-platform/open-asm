import { NotificationType } from '@/common/enums/enum';
import type { UserSettings } from '@/modules/auth/entities/user-settings';
import { User } from '@/modules/auth/entities/user.entity';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type Repository } from 'typeorm';

/** A user's notification choices with every default already applied. */
export interface UserNotificationConfig {
  userId: string;
  types: Record<NotificationType, { inApp: boolean }>;
}

/**
 * The only reader of `users.settings.notifications`, and the only place that
 * knows the default: anything but an explicit `false` means enabled.
 */
@Injectable()
export class NotificationConfigService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  /**
   * One resolved config per existing user, in the order of `userIds`. Unknown
   * ids are left out and duplicates collapse.
   */
  async getNotificationConfigs(
    userIds: string[],
  ): Promise<UserNotificationConfig[]> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return [];

    const users = await this.userRepo.find({
      // `settings` is `select: false` on the entity: it has to be named.
      select: { id: true, settings: true },
      where: { id: In(ids) },
    });
    const byId = new Map(users.map((user) => [user.id, user]));

    return ids.flatMap((id) => {
      const user = byId.get(id);
      return user
        ? [{ userId: id, types: this.resolveTypes(user.settings) }]
        : [];
    });
  }

  /**
   * The column is free-form jsonb, so any level may be absent or of the wrong
   * shape; optional chaining makes all of those read as "not `false`".
   */
  private resolveTypes(
    settings: UserSettings | null | undefined,
  ): UserNotificationConfig['types'] {
    return Object.fromEntries(
      Object.values(NotificationType).map((type) => [
        type,
        { inApp: settings?.notifications?.[type]?.inApp !== false },
      ]),
    ) as UserNotificationConfig['types'];
  }
}
