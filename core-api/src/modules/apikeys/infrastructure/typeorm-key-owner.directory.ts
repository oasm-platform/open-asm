import { User } from '@/modules/auth/entities/user.entity';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type Repository } from 'typeorm';
import type {
  KeyOwnerAccount,
  KeyOwnerDirectory,
  KeyOwnerSummary,
} from '../application/key-owner.port';

/** The `banExpires` column is a `date`: the driver may hand back a string. */
function toBanExpiry(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  // An expiry that cannot be read counts as a permanent ban, never as none
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Read-only view of the users table for key owners. */
@Injectable()
export class TypeOrmKeyOwnerDirectory implements KeyOwnerDirectory {
  constructor(
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  async findSummaries(
    userIds: string[],
  ): Promise<Map<string, KeyOwnerSummary>> {
    const ids = [...new Set(userIds)];
    const found = new Map<string, KeyOwnerSummary>();
    if (ids.length === 0) return found;
    const rows = await this.users.find({
      where: { id: In(ids) },
      select: { id: true, name: true, image: true },
    });
    for (const row of rows) {
      found.set(row.id, {
        id: row.id,
        name: row.name,
        image: row.image ?? null,
      });
    }
    return found;
  }

  async findAccount(userId: string): Promise<KeyOwnerAccount | null> {
    const user = await this.users.findOne({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        name: true,
        image: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        banned: true,
        banExpires: true,
      },
    });
    if (!user) return null;
    return {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      name: user.name,
      image: user.image ?? null,
      role: user.role,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      banned: user.banned === true,
      banExpires: toBanExpiry(user.banExpires),
    };
  }
}
