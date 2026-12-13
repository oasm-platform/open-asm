import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  Relation,
} from 'typeorm';
import { AgentExplorationNode } from './exploration-node.entity';

/**
 * Links a graph node to an OASM asset. Deleting the asset or the node removes
 * the anchor. `taskId` repeats the node's task so coverage counts need no join.
 */
@Entity('agent_exploration_anchors')
@Index('IDX_agent_exploration_anchors_asset', ['assetId'])
@Index('IDX_agent_exploration_anchors_task_asset', ['taskId', 'assetId'])
export class AgentExplorationAnchor {
  @PrimaryColumn({ type: 'uuid' })
  nodeId: string;

  @ManyToOne(() => AgentExplorationNode, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'nodeId' })
  node: Relation<AgentExplorationNode>;

  @PrimaryColumn({ type: 'uuid' })
  assetId: string;

  // Named, not imported: the link to assets lives in the database only
  @ManyToOne('Asset', { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'assetId' })
  asset: Relation<object>;

  @Column({ type: 'uuid' })
  taskId: string;
}
