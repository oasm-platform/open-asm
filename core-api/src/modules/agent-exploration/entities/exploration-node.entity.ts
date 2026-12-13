import type { ActorKind, IntentStatus, NodeKind } from '../domain/node-kind';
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
 * A node of the exploration graph. The intent-only columns (`status`,
 * `claimedBy`, `claimedAt`, `attempts`, `version`) drive the frontier:
 * an intent is claimed with a compare-and-set on `version`.
 */
@Entity('agent_exploration_nodes')
@Index('IDX_agent_exploration_nodes_task_kind_created', ['taskId', 'kind', 'createdAt'])
// The frontier: open intents of a task, oldest first
@Index('IDX_agent_exploration_nodes_frontier', ['taskId', 'createdAt'], {
  where: `"kind" = 'intent' AND "status" = 'open'`,
})
@Index('IDX_agent_exploration_nodes_subagent', ['subagentId'], {
  where: '"subagentId" IS NOT NULL',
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

  /** The subagent run that works the intent; no FK, like the notebook */
  @Column({ type: 'uuid', nullable: true })
  subagentId: string | null;

  @Column({ type: 'uuid', nullable: true })
  vulnerabilityId: string | null;

  // Named, not imported: agent-exploration never imports the vulnerabilities module
  @ManyToOne('Vulnerability', { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'vulnerabilityId' })
  vulnerability: Relation<object> | null;

  @Column({ type: 'varchar', length: 12, nullable: true })
  status: IntentStatus | null;

  @Column({ type: 'varchar', nullable: true })
  claimedBy: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  claimedAt: Date | null;

  @Column({ type: 'smallint', default: 0 })
  attempts: number;

  @Column({ type: 'int', default: 1 })
  version: number;

  @Column({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
