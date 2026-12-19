import { BaseEntity } from '@/common/entities/base.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { Column, Entity, Index, JoinColumn, ManyToOne, Relation } from 'typeorm';
import { Tool } from './tools.entity';

@Entity('workspace_tools')
// Unique: install and the preinstalled backfill rely on ON CONFLICT DO NOTHING.
@Index('IDX_wt_toolId_workspaceId', ['tool', 'workspace'], { unique: true })
@Index('IDX_wt_workspaceId', ['workspace'])
export class WorkspaceTool extends BaseEntity {
  @ManyToOne(() => Tool, (tool) => tool.workspaceTools)
  @JoinColumn({ name: 'toolId' })
  tool: Relation<Tool>;

  @ManyToOne(() => Workspace, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'workspaceId' })
  workspace: Relation<Workspace>;

  @Column({ default: true })
  isEnabled: boolean;
}
