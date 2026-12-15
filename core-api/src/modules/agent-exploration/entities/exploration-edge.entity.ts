import type { EdgeKind } from '../domain/node-kind';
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
import { AgentExplorationTask } from './exploration-task.entity';

/** A directed edge between two nodes of a task: yields, derived_from, proves or verifies */
@Entity('agent_exploration_edges')
@Index('IDX_agent_exploration_edges_to', ['toId'])
@Index('IDX_agent_exploration_edges_task', ['taskId'])
export class AgentExplorationEdge {
  @Column({ type: 'uuid' })
  taskId: string;

  @ManyToOne(() => AgentExplorationTask, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'taskId' })
  task: Relation<AgentExplorationTask>;

  @PrimaryColumn({ type: 'uuid' })
  fromId: string;

  @ManyToOne(() => AgentExplorationNode, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'fromId' })
  from: Relation<AgentExplorationNode>;

  @PrimaryColumn({ type: 'uuid' })
  toId: string;

  @ManyToOne(() => AgentExplorationNode, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'toId' })
  to: Relation<AgentExplorationNode>;

  @PrimaryColumn({ type: 'varchar', length: 14 })
  kind: EdgeKind;
}
