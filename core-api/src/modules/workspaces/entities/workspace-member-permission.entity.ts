import { BaseEntity } from '@/common/entities/base.entity';
import { Entity, Index, JoinColumn, ManyToOne, Relation } from 'typeorm';
import { WorkspaceMembers } from './workspace-members.entity';
import { WorkspacePermission } from './workspace-permission.entity';

@Entity('workspace_member_permissions')
@Index('IDX_wmp_member_permission', ['member', 'permission'], { unique: true })
@Index('IDX_wmp_permissionId', ['permission'])
export class WorkspaceMemberPermission extends BaseEntity {
  @ManyToOne(
    () => WorkspaceMembers,
    (member) => member.memberPermissions,
    { onDelete: 'CASCADE', nullable: false },
  )
  @JoinColumn({ foreignKeyConstraintName: 'FK_wmp_member' })
  member: Relation<WorkspaceMembers>;

  @ManyToOne(
    () => WorkspacePermission,
    (permission) => permission.memberPermissions,
    { onDelete: 'CASCADE', nullable: false },
  )
  @JoinColumn({ foreignKeyConstraintName: 'FK_wmp_permission' })
  permission: Relation<WorkspacePermission>;
}
