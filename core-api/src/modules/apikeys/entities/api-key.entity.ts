import {
  API_KEY_LAST_CHARS_LENGTH,
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_PUBLIC_ID_LENGTH,
} from '@/common/constants/app.constants';
import { BaseEntity } from '@/common/entities/base.entity';
import { User } from '@/modules/auth/entities/user.entity';
import { WorkspaceMembers } from '@/modules/workspaces/entities/workspace-members.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  Relation,
} from 'typeorm';

/**
 * Persistence shape of the ApiKey aggregate (see `infrastructure/api-key.mapper.ts`).
 * The owner's user id is not a column: it is the member's user, joined on read.
 * `secretHash` is the SHA-256 of the whole token and never leaves the server.
 */
@Entity('api_keys')
@Index('IDX_api_keys_workspace_member', ['workspaceId', 'memberId'])
export class ApiKeyEntity extends BaseEntity {
  @Column({ type: 'uuid' })
  workspaceId: string;

  @ManyToOne(() => Workspace, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'workspaceId' })
  workspace?: Relation<Workspace>;

  /** The member that owns the key; deleting the member (or workspace) deletes the key. */
  @Column({ type: 'uuid' })
  memberId: string;

  @ManyToOne(() => WorkspaceMembers, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'memberId' })
  member?: Relation<WorkspaceMembers>;

  @Column({ type: 'varchar', length: API_KEY_NAME_MAX_LENGTH })
  name: string;

  @Index('UQ_api_keys_publicId', { unique: true })
  @Column({ type: 'varchar', length: API_KEY_PUBLIC_ID_LENGTH })
  publicId: string;

  @Column({ type: 'char', length: 64 })
  secretHash: string;

  /** Last 3 characters of the secret (~18 of its ~256 bits), to recognise a key in a list. */
  @Column({ type: 'varchar', length: API_KEY_LAST_CHARS_LENGTH })
  lastChars: string;

  /** Granted at issue time; what the key may use now is limited by its owner's current permissions. */
  @Column('text', { array: true })
  scopes: string[];

  @Column({ type: 'timestamp', nullable: true })
  expiresAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  lastUsedAt: Date | null;

  /** Set while the key is switched off; null when it is enabled. */
  @Column({ type: 'timestamp', nullable: true })
  disabledAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  disabledById: string | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'disabledById' })
  disabledBy?: Relation<User> | null;

  /** Keeps the hash out of any accidental serialisation of the row. */
  toJSON(): Partial<ApiKeyEntity> {
    const copy: Partial<ApiKeyEntity> = { ...this };
    delete copy.secretHash;
    return copy;
  }
}
