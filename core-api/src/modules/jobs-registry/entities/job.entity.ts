import { BaseEntity } from '@/common/entities/base.entity';
import { JobPriority, JobStatus, ToolCategory } from '@/common/enums/enum';
import { AssetService } from '@/modules/assets/entities/asset-services.entity';
import { Asset } from '@/modules/assets/entities/assets.entity';
import { ToolConfigProfile } from '@/modules/tools/entities/tool-config-profiles.entity';
import { Tool } from '@/modules/tools/entities/tools.entity';
import { ApiProperty } from '@nestjs/swagger';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  Relation,
} from 'typeorm';
import { JobErrorLog } from './job-error-log.entity';
import { JobHistory } from './job-history.entity';

@Entity('jobs')
// Dispatch index. Backs the claim query, which orders by
// `priority DESC, "createdAt" ASC` — ascending `createdAt` is the FIFO
// tie-breaker within a priority band. TypeORM cannot express per-column
// direction in a decorator, so the columns are declared here without one and
// the migration creates them as `"priority" DESC, "createdAt" ASC`.
@Index('IDX_jobs_dispatch', ['status', 'priority', 'createdAt'])
@Index('IDX_jobs_asset_status', ['asset', 'status'])
@Index('IDX_jobs_tool', ['tool'])
@Index('IDX_jobs_workerId_status', ['workerId', 'status'])
@Index('IDX_jobs_jobHistoryId_status', ['jobHistory', 'status'])
@Index('IDX_jobs_assetServiceId', ['assetService'])
@Index('IDX_jobs_category_status', ['category', 'status'])
export class Job extends BaseEntity {
  /**
   * The asset this job belongs to.
   */
  @ApiProperty({ type: () => Asset })
  @ManyToOne(() => Asset, (asset) => asset.jobs, {
    onDelete: 'CASCADE',
  })
  asset: Relation<Asset>;

  /**
   * The category of the tool used in the job.
   */
  @ApiProperty()
  @Column({ type: 'varchar' })
  category: ToolCategory;

  /**
   * The current status of the job.
   */
  @ApiProperty()
  @Column({ type: 'varchar', default: JobStatus.PENDING })
  status?: JobStatus;

  /**
   * The timestamp when the job was picked up by a worker.
   */
  @ApiProperty()
  @Column({ nullable: true })
  pickJobAt?: Date;

  /**
   * The priority of the job.
   */
  @Column({ type: 'varchar', default: JobPriority.BACKGROUND })
  priority?: JobPriority;

  /**
   * The ID of the worker that is processing the job.
   */
  @Column({ nullable: true })
  workerId?: string;

  /**
   * The tool used for this job.
   */
  @ApiProperty({ type: () => Tool })
  @ManyToOne(() => Tool, (tool) => tool.jobs, {
    onDelete: 'CASCADE',
  })
  tool: Relation<Tool>;

  /**
   * The raw result from the tool execution.
   */
  @Column({ type: 'json', nullable: true })
  rawResult?: object;

  /**
   * The timestamp when the job was completed.
   */
  @ApiProperty()
  @Column({ nullable: true })
  completedAt?: Date;

  /**
   * The history of this job.
   */
  @ManyToOne(() => JobHistory, (jobHistory) => jobHistory.jobs, {
    onDelete: 'CASCADE',
  })
  jobHistory: Relation<JobHistory>;

  /**
   * Flag to indicate if the raw result should be saved.
   */
  @Column({ default: false })
  isSaveRawResult?: boolean;

  /**
   * Flag to indicate if the processed data should be saved.
   */
  @Column({ default: true })
  isSaveData?: boolean;

  /**
   * Flag to publish event redis for all system.
   */
  @Column({ default: false })
  isPublishEvent?: boolean;

  /**
   * The path to the result file.
   */
  @Column({ nullable: true })
  pathResult?: string;

  /**
   * The command executed for this job.
   */
  @ApiProperty()
  @Column({ nullable: true })
  command?: string;

  /**
   * Reference to the tool config profile used for this job.
   */
  @Column({ type: 'uuid', nullable: true })
  configProfileId?: string;

  /**
   * The tool config profile relation for this job.
   */
  @ManyToOne(() => ToolConfigProfile, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'configProfileId',
    foreignKeyConstraintName: 'FK_jobs_configProfileId',
  })
  configProfile?: Relation<ToolConfigProfile>;

  /**
   * Inline config snapshot from workflow job (merged final).
   * Worker reads this directly — no runtime merge needed.
   */
  @Column({ type: 'jsonb', nullable: true })
  config?: Record<string, unknown> | null;

  /**
   * What a connector job was created for, as the `inputs` it receives: a
   * `target` that is a host, `host:port` or URL depending on the kind of
   * data (see step-inputs.ts). Null for built-in tools, repositories (their
   * credentials are resolved when the job is claimed, never stored) and jobs
   * created before this column.
   */
  @ApiProperty({ type: Object, required: false, nullable: true })
  @Column({ type: 'jsonb', nullable: true })
  inputs?: Record<string, string> | null;

  /**
   * The asset service this job belongs to.
   */
  @ApiProperty()
  @Column({ type: 'varchar', nullable: true })
  assetServiceId?: string;

  @ApiProperty({ type: () => AssetService })
  @ManyToOne(() => AssetService, (assetService) => assetService.jobs, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'assetServiceId' })
  assetService?: Relation<AssetService>;

  @Column({ default: 0 })
  retryCount: number;

  @ApiProperty({ type: () => [JobErrorLog] })
  @OneToMany(() => JobErrorLog, (jobErrorLog) => jobErrorLog.job, {
    onDelete: 'CASCADE',
  })
  errorLogs: Relation<JobErrorLog[]>;
}
