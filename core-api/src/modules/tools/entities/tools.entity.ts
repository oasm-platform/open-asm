import { JobPriority, WorkerType } from '@/common/enums/enum';
import { JobDataResultType } from '@/common/types/app.types';
import { AssetTag } from '@/modules/assets/entities/asset-tags.entity';
import { Job } from '@/modules/jobs-registry/entities/job.entity';
import { ToolProvider } from '@/modules/providers/entities/provider.entity';
import { Vulnerability } from '@/modules/vulnerabilities/entities/vulnerability.entity';
import { WorkerInstance } from '@/modules/workers/entities/worker.entity';
import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString } from 'class-validator';
import {
  Check,
  Column,
  Entity,
  Generated,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  Relation,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { ToolCategorySpec } from '../tool-categories';
import { WorkspaceTool } from './workspace-tools.entity';

@Entity('tools')
@Unique(['name'])
@Check(
  'CHK_tools_categories_not_empty',
  `jsonb_typeof("categories") = 'array' AND jsonb_array_length("categories") > 0`,
)
export class Tool {
  @ApiProperty()
  @PrimaryColumn({ type: 'uuid' })
  @Generated('uuid')
  id?: string;

  @ApiProperty()
  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt?: Date;

  @ApiProperty()
  @UpdateDateColumn()
  updatedAt?: Date;

  @ApiProperty()
  @IsString()
  @Column()
  name: string;

  @ApiProperty()
  @IsString()
  @IsOptional()
  @Column({ nullable: true })
  description: string;

  @ApiProperty()
  @IsOptional()
  @IsString()
  @Column({ type: 'varchar', nullable: true })
  command?: string | null;

  @OneToMany(() => WorkspaceTool, (workspaceTool) => workspaceTool.tool)
  workspaceTools?: Relation<WorkspaceTool[]>;

  /**
   * Modes this tool runs in, in order; the first is the default for a workflow
   * step that names none. Each carries the target types it may scan — jobs are
   * only created for assets of the chosen category's target types.
   * Built-ins declare them in built-in-tools.ts; connectors in manifest
   * `capabilities`. Resolve through `resolveToolCategory()`.
   */
  @ApiProperty({ type: ToolCategorySpec, isArray: true })
  @Column({ type: 'jsonb' })
  categories?: ToolCategorySpec[];

  @ApiProperty()
  @IsOptional()
  @IsString()
  @Column({ nullable: true })
  version?: string;

  @ApiProperty({ nullable: true, required: false })
  @IsOptional()
  @IsString()
  @Column({ nullable: true })
  logoUrl?: string;

  // @ApiProperty()
  // Called only with non-empty output (job-result.processor.ts)
  parser?: (result: string) => JobDataResultType;

  @ApiProperty()
  @Column({ type: 'boolean', default: false })
  isBuiltIn?: boolean;

  @ApiProperty()
  isInstalled?: boolean;

  @ApiProperty()
  @Column({ type: 'boolean', default: false })
  isOfficialSupport?: boolean;

  @ApiProperty()
  @Column({ type: 'varchar', default: WorkerType.BUILT_IN })
  @IsEnum(WorkerType)
  type?: WorkerType;

  @OneToMany(() => Job, (job) => job.tool, {
    onDelete: 'CASCADE',
  })
  jobs?: Relation<Job[]>;

  @OneToMany(() => Vulnerability, (vulnerability) => vulnerability.tool, {
    onDelete: 'CASCADE',
  })
  vulnerabilities?: Relation<Vulnerability[]>;

  @OneToMany(() => AssetTag, (assetTag) => assetTag.tool, {
    onDelete: 'CASCADE',
  })
  assetTags?: Relation<AssetTag[]>;

  @ApiProperty()
  @Column({ name: 'providerId', nullable: true })
  providerId?: string;

  @ManyToOne(() => ToolProvider, (provider) => provider.tools, {
    nullable: true,
    onDelete: 'SET NULL',
  })
  provider?: Relation<ToolProvider>;

  @OneToMany(() => WorkerInstance, (workerInstance) => workerInstance.tool)
  workers?: Relation<WorkerInstance[]>;

  @Column({ type: 'varchar', default: JobPriority.BACKGROUND })
  priority?: JobPriority;

  @ApiProperty({ required: false })
  availableWorkersCount?: number;

  @ApiProperty({ required: false })
  hasConfigProfile?: boolean | null;

  @ApiProperty({ required: false })
  isReady?: boolean;

  /** From the connector manifest: the AI agent exposes this tool as a callable tool. */
  @ApiProperty({ required: false })
  agentTool?: boolean;

  /**
   * From the connector manifest `name` (e.g. "Obscura browser"). `name` stays the
   * slug, which jobs and workflows reference; clients show this when present.
   */
  @ApiProperty({ required: false })
  displayName?: string;

  /** From the connector manifest: installed in every workspace and cannot be uninstalled. */
  @ApiProperty({ required: false })
  preinstalled?: boolean;
}
