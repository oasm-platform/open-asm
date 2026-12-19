import { BaseEntity } from '@/common/entities/base.entity';
import { User } from '@/modules/auth/entities/user.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { TelegramConnect } from './telegram-connect.entity';
import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  Relation,
} from 'typeorm';

/**
 * Represents a third-party integration connected to a workspace.
 * Config is stored as JSONB and validated against JSON Schema per app_type + category.
 */
@Entity('integrations')
@Index('IDX_integrations_workspace', ['workspace'])
@Index('IDX_integrations_syncSchedule_syncJobId', ['syncSchedule', 'syncJobId'])
export class Integration extends BaseEntity {
  @ApiProperty({
    example: 'My Jira Integration',
    description: 'Human-readable name',
  })
  @IsString()
  @Column('text')
  name: string;

  @ApiProperty({ required: false, description: 'Optional description' })
  @IsOptional()
  @IsString()
  @Column('text', { nullable: true })
  description?: string;

  @ApiProperty({ example: 'jira', description: 'Third-party app identifier' })
  @IsString()
  @Column('text')
  appType: string;

  @ApiProperty({
    example: 'TICKETING',
    description:
      'Primary capability. For single-capability apps this is the only one.',
  })
  @IsString()
  @Column('text')
  category: string;

  /**
   * Enabled capabilities (IntegrationType values). Always contains `category`.
   * Legacy single-capability rows hold `[category]` (backfilled by migration);
   * read it through `resolveCapabilities()`, which also covers an empty array.
   */
  @ApiProperty({
    type: [String],
    example: ['SOURCE_CODE', 'TICKETING'],
    description: 'Enabled capabilities of this integration',
  })
  @Column('text', { array: true, default: () => "'{}'" })
  capabilities: string[];

  @ApiProperty({
    description: 'App-specific configuration validated via JSON Schema',
  })
  @Column('jsonb', { default: '{}' })
  config: Record<string, unknown>;

  @ApiProperty({ description: 'Workspace this integration belongs to' })
  @ManyToOne(() => Workspace, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'workspaceId' })
  workspace: Relation<Workspace>;

  @Column('uuid')
  workspaceId: string;

  @ApiProperty({ description: 'User who created this integration' })
  @ManyToOne(() => User, {
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'createdById' })
  createdBy: Relation<User>;

  @Column('uuid', { nullable: true })
  createdById: string;

  @ApiProperty({
    description:
      'Cron schedule for periodic asset sync (5-field cron or "disabled")',
  })
  @Column('varchar', { default: 'disabled' })
  syncSchedule: string;

  @Column('varchar', { nullable: true })
  syncJobId: string | null;

  @Column('timestamptz', { nullable: true })
  lastRunAt: Date | null;

  @OneToMany(
    () => TelegramConnect,
    (telegramConnect) => telegramConnect.integration,
  )
  telegramConnects: Relation<TelegramConnect[]>;
}
