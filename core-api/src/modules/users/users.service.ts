import { BOT_EMAIL, BOT_ID, BOT_NAME } from '@/common/constants/app.constants';
import { NotificationType, Role } from '@/common/enums/enum';
import { NotFoundError } from '@/common/errors/domain.errors';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../auth/entities/user.entity';

/** The jsonb value, or `{}` when it is SQL NULL, JSON null or not an object. */
const jsonbObject = (value: string) =>
  `CASE WHEN jsonb_typeof(${value}) = 'object' THEN ${value} ELSE '{}'::jsonb END`;

const NOTIFICATIONS = `"settings" -> 'notifications'`;
const TYPE_ENTRY = `"settings" -> 'notifications' -> CAST(:notificationType AS text)`;

/**
 * `users.settings` with `notifications.<type>.inApp` set. It is computed from
 * the row being updated, so concurrent toggles cannot overwrite each other, and
 * `||` keeps every other key at its level.
 */
const SETTINGS_WITH_IN_APP = `(${jsonbObject('"settings"')}) || jsonb_build_object('notifications', (${jsonbObject(NOTIFICATIONS)}) || jsonb_build_object(CAST(:notificationType AS text), (${jsonbObject(TYPE_ENTRY)}) || jsonb_build_object('inApp', CAST(:inApp AS boolean))))`;

@Injectable()
export class UsersService implements OnModuleInit {
  constructor(
    @InjectRepository(User)
    public usersRepository: Repository<User>,
  ) {}

  async onModuleInit() {
    // Check if bot already exists in DB
    const existingBot = await this.usersRepository.findOne({
      where: { id: BOT_ID },
    });

    if (!existingBot) {
      // Create bot user if not exists
      const bot = this.usersRepository.create({
        id: BOT_ID,
        name: BOT_NAME,
        email: BOT_EMAIL,
        role: Role.BOT,
        emailVerified: true,
      });
      await this.usersRepository.save(bot);
    }
  }

  /** Turns the in-app notification of one type on or off for one user. */
  async setInAppNotification(
    userId: string,
    type: NotificationType,
    enabled: boolean,
  ): Promise<void> {
    const { affected } = await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({ settings: () => SETTINGS_WITH_IN_APP })
      .where({ id: userId })
      .setParameters({ notificationType: type, inApp: enabled })
      .execute();

    if (!affected) {
      throw new NotFoundError('User not found');
    }
  }
}
