import { BaseEntity } from '@/common/entities/base.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  Relation,
} from 'typeorm';
import { Tool } from './tools.entity';

@Entity('tool_config_profiles')
@Index('IDX_tcp_workspace_tool_name', ['workspace', 'tool', 'name'], {
  unique: true,
})
@Index('IDX_tcp_workspaceId', ['workspace'])
@Index('IDX_tcp_toolId', ['tool'])
export class ToolConfigProfile extends BaseEntity {
  @ManyToOne(() => Tool, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'toolId', foreignKeyConstraintName: 'FK_tcp_tool' })
  tool: Relation<Tool>;

  @ManyToOne(() => Workspace, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({
    name: 'workspaceId',
    foreignKeyConstraintName: 'FK_tcp_workspace',
  })
  workspace: Relation<Workspace>;

  @Column({ type: 'varchar', length: 128 })
  name: string;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  config: Record<string, unknown>;

  @Column({ default: false })
  isDefault: boolean;
}
