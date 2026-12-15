import type { ActorKind, CandidateStatus, NodeKind } from '../domain/node-kind';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  Relation,
} from 'typeorm';
import { AgentExplorationTask } from './exploration-task.entity';

/**
 * A node of the exploration graph: the goal, or what runs and the operator put
 * in it. `status` is only set on candidates; its changes are written under the
 * task's optimistic version, so a node has no version of its own.
 */
@Entity('agent_exploration_nodes')
@Index('IDX_agent_exploration_nodes_task_kind_created', ['taskId', 'kind', 'createdAt'])
@Index('IDX_agent_exploration_nodes_subagent', ['subagentId'], {
  where: '"subagentId" IS NOT NULL',
})
@Index('IDX_agent_exploration_nodes_vulnerability', ['vulnerabilityId'], {
  where: '"vulnerabilityId" IS NOT NULL',
})
export class AgentExplorationNode {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'uuid' })
  taskId: string;

  @ManyToOne(() => AgentExplorationTask, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'taskId' })
  task: Relation<AgentExplorationTask>;

  @Column({ type: 'varchar', length: 12 })
  kind: NodeKind;

  @Column({ type: 'varchar', length: 500 })
  title: string;

  @Column({ type: 'text', default: '' })
  summary: string;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  data: Record<string, unknown>;

  @Column({ type: 'varchar', length: 12 })
  actor: ActorKind;

  /** The subagent run that wrote the node; no FK, like the notebook */
  @Column({ type: 'uuid', nullable: true })
  subagentId: string | null;

  @Column({ type: 'uuid', nullable: true })
  vulnerabilityId: string | null;

  // Named, not imported: agent-exploration never imports the vulnerabilities module
  @ManyToOne('Vulnerability', { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'vulnerabilityId' })
  vulnerability: Relation<object> | null;

  @Column({ type: 'varchar', length: 12, nullable: true })
  status: CandidateStatus | null;

  @Column({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
