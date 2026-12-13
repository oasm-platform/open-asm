import type {
  ExplorationBudget,
  ExplorationUsage,
} from '../domain/budget';
import type { PlannerTodo } from '../domain/exploration-task.aggregate';
import type { TaskStatus } from '../domain/node-kind';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  Relation,
} from 'typeorm';
import { counterTransformer } from './counter.transformer';

/**
 * One autonomous run toward a goal in an agent conversation. The aggregate
 * root of the exploration graph; `version` is the optimistic lock every
 * graph write checks. A conversation has at most one `running` task.
 */
@Entity('agent_exploration_tasks')
@Index('UQ_agent_exploration_tasks_running_conversation', ['conversationId'], {
  unique: true,
  where: `"status" = 'running'`,
})
@Index('IDX_agent_exploration_tasks_workspace_status', ['workspaceId', 'status'])
export class AgentExplorationTask {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'uuid' })
  conversationId: string;

  // Named, not imported: agent-exploration never imports the agents module
  @ManyToOne('AgentConversation', { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'conversationId' })
  conversation: Relation<object>;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'varchar' })
  createdBy: string;

  @Column({ type: 'varchar', length: 24 })
  status: TaskStatus;

  @Column({ type: 'uuid', nullable: true })
  goalNodeId: string | null;

  @Column({ type: 'bigint', default: 0, transformer: counterTransformer })
  graphVersion: number;

  @Column({ type: 'bigint', default: 0, transformer: counterTransformer })
  lastPlannedVersion: number;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  plannerTodos: PlannerTodo[];

  @Column({ type: 'jsonb' })
  budget: ExplorationBudget;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  usage: ExplorationUsage;

  @Column({ type: 'smallint', default: 3 })
  maxWorkers: number;

  @Column({ type: 'text', nullable: true })
  endReason: string | null;

  @Column({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  startedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  @Column({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;

  @Column({ type: 'int', default: 1 })
  version: number;
}
