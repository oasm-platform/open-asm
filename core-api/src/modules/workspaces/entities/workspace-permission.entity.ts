import { BaseEntity } from '@/common/entities/base.entity';
import { ApiProperty } from '@nestjs/swagger';
import {
  Column,
  Entity,
  Index,
  ManyToOne,
  OneToMany,
  JoinColumn,
  Relation,
} from 'typeorm';
import { Workspace } from './workspace.entity';
import { WorkspaceMemberPermission } from './workspace-member-permission.entity';

@Entity('workspace_permissions')
@Index('IDX_wp_workspace_name', ['workspace', 'name'], { unique: true })
@Index('IDX_wp_workspaceId', ['workspace'])
export class WorkspacePermission extends BaseEntity {
  @ManyToOne(() => Workspace, (workspace) => workspace.permissions, {
    onDelete: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ foreignKeyConstraintName: 'FK_wp_workspace' })
  workspace: Relation<Workspace>;

  @ApiProperty({ example: 'Viewer', description: 'Permission group name' })
  @Column('text')
  name: string;

  @ApiProperty({
    example: ['project.read', 'target.read'],
    description:
      'Permission keys granted by this group. Wildcard "*" grants everything (system Admin group only).',
  })
  @Column('text', { array: true, default: () => "'{}'" })
  permissions: string[];

  @ApiProperty({
    default: false,
    description: 'System groups (e.g. Admin) cannot be edited or deleted',
  })
  @Column({ default: false })
  isSystem: boolean;

  @OneToMany(
    () => WorkspaceMemberPermission,
    (memberPermission) => memberPermission.permission,
  )
  memberPermissions: Relation<WorkspaceMemberPermission[]>;

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      permissions: this.permissions,
      isSystem: this.isSystem,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}
