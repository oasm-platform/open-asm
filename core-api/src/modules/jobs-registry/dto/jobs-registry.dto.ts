import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { DataKind, JobRunType, JobStatus, ToolCategory } from '@/common/enums/enum';
import { JobDataResultType } from '@/common/types/app.types';
import { Asset } from '@/modules/assets/entities/assets.entity';
import { DiscoveredUrl } from '@/modules/assets/entities/discovered-url.entity';
import { HttpResponse } from '@/modules/assets/entities/http-response.entity';
import { Tool } from '@/modules/tools/entities/tools.entity';
import { Vulnerability } from '@/modules/vulnerabilities/entities/vulnerability.entity';
import { Workflow } from '@/modules/workflows/entities/workflow.entity';
import { ApiHideProperty, ApiProperty, PickType } from '@nestjs/swagger';
import { Expose, Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import { JobHistory } from '../entities/job-history.entity';
import { Job } from '../entities/job.entity';

type RawGrpcResponse = {
  error?: boolean;
  raw?: string;
  assets?: Asset[];
  httpResponse?: HttpResponse;
  numbers?: number[];
  vulnerabilities?: Vulnerability[];
};

export class GetNextJobResponseDto extends PickType(Job, [
  'id',
  'category',
  'status',
  'priority',
  'createdAt',
  'updatedAt',
  'command',
  'asset',
]) {}

/** Extended result returned by getNextJob for connector-capable workers. */
export interface GetNextJobResult extends GetNextJobResponseDto {
  tool?: { id: string; name: string };
  workspaceId?: string;
  configProfileId?: string;
  config?: Record<string, unknown> | null;
  /** The inputs the job was created for (see Job.inputs). */
  inputs?: Record<string, string> | null;
  /** The job's run, for `WorkflowRunnerService.onJobTerminal` after a dispatch failure. */
  jobHistoryId?: string;
  /** `jobs.retryCount` at the claim: which run of the job this is (proto `run_generation`). */
  runGeneration?: number;
}

export class WorkerIdParams {
  @ApiProperty()
  @IsUUID()
  workerId: string;
}

export class DataPayloadResult {
  @ApiProperty()
  @IsOptional()
  @IsBoolean()
  @Expose()
  @Transform(({ value }: { value: boolean }) => value ?? false)
  error: boolean;

  @ApiProperty()
  @IsOptional()
  @Expose()
  @Transform(({ value }: { value: string }) => value ?? null)
  raw?: string | null;

  @ApiProperty()
  @IsOptional()
  @Expose()
  @Transform(
    ({ obj, value }: { obj: RawGrpcResponse; value: JobDataResultType }) => {
      if (value) return value;
      const unwrap = <T>(
        field: T | { values: T } | undefined,
      ): T | undefined => {
        if (!field) return undefined;
        if (typeof field === 'object' && 'values' in field) {
          return field.values;
        }
        return field;
      };

      return (
        unwrap(obj.assets) ??
        unwrap(obj.httpResponse) ??
        unwrap(obj.numbers) ??
        unwrap(obj.vulnerabilities)
      );
    },
  )
  payload: JobDataResultType;
}

const RUN_GENERATION_DESCRIPTION =
  'Run of the job this report belongs to (Job.run_generation at the claim); a report of an earlier run is discarded';

/** `null` passes `@IsOptional`; it names no run, like an omitted field. */
const nullAsAbsent = ({ value }: { value: number | null | undefined }) =>
  value ?? undefined;

export class UpdateResultDto {
  @ApiProperty()
  @IsUUID()
  @Expose()
  jobId: string;

  @ApiProperty()
  @IsObject()
  @Type(() => DataPayloadResult)
  @Expose()
  data: DataPayloadResult;

  @ApiProperty({ required: false, description: RUN_GENERATION_DESCRIPTION })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Expose()
  @Transform(nullAsAbsent)
  runGeneration?: number;
}

export class GetManyJobsQueryParams extends GetManyBaseQueryParams {
  @ApiProperty({
    description: 'Filter jobs by status',
    enum: [...Object.values(JobStatus), 'all'],
    default: 'all',
  })
  @IsIn([...Object.values(JobStatus), 'all'])
  jobStatus: JobStatus | 'all';

  @ApiProperty({
    description: 'Filter jobs by worker name',
    enum: [...Object.values(ToolCategory), 'all'],
    default: 'all',
  })
  @IsIn([...Object.values(ToolCategory), 'all'])
  workerName: ToolCategory | 'all';
}

export class JobTimelineItem {
  @ApiProperty()
  name: string;

  @ApiProperty()
  target: string;

  @ApiProperty()
  targetId: string;

  @ApiProperty()
  jobHistoryId: string;

  @ApiProperty()
  startTime: Date;

  @ApiProperty()
  endTime: Date;

  @ApiProperty()
  status: JobStatus;

  @ApiProperty()
  description?: string;

  @ApiProperty()
  toolCategory?: ToolCategory;

  @ApiProperty()
  duration?: number;
}

/**
 * Represents the raw SQL query result for the jobs timeline query.
 * This interface maps directly to the columns returned by the jobs timeline SQL query.
 */
export interface JobTimelineQueryResult {
  name: string;
  target: string;
  target_id: string;
  jobHistoryId: string;
  start_time: Date;
  end_time: Date;
  statuses: string;
  description: string;
  tool_category: ToolCategory;
  duration_seconds: number;
}

export class JobTimelineResponseDto {
  @ApiProperty({ type: [JobTimelineItem] })
  data: JobTimelineItem[];
}
export class CreateJobsDto {
  @ApiProperty()
  @IsUUID('all', { each: true })
  toolIds: string[];

  @ApiProperty()
  @IsUUID()
  targetId: string;
}

export class CreateJobs extends PickType(Job, [
  'priority',
  'isSaveRawResult',
  'isSaveData',
  'command',
  'isPublishEvent',
] as const) {
  tool: Tool;
  /** Category to run; omitted → the tool's first category. */
  category?: ToolCategory;
  /**
   * Input kinds the step takes, best first; omitted → the category's
   * `inputs`. Must be among them (see tools/tool-io.ts).
   */
  input?: DataKind[];
  targetIds?: string[];
  assetIds?: string[];
  /**
   * Narrows an asset-service fan-out to specific services. Lets a workflow
   * advance from one asset-service job to the next step for that SAME service,
   * instead of re-creating the step for every live service of the asset.
   */
  assetServiceIds?: string[];
  workspaceId: string;
  workflow?: Workflow;
  jobHistory?: JobHistory;
  jobName?: string;
  jobRunType?: JobRunType;
  configProfileId?: string;
  config?: Record<string, unknown>;
  /** Config under the profile, unlike `config` (see resolveConfigForJob). */
  defaults?: Record<string, unknown>;
  /** Saved templates to run (TemplatesService.run); never read from `config`. */
  customTemplateIds?: string[];
}

// --- Category-Specific Result DTOs ---

export class BaseResultDto {
  @ApiProperty({ description: 'Job ID to update' })
  @IsUUID()
  @Expose()
  jobId: string;

  @ApiProperty({ description: 'Indicates if result is an error' })
  @IsOptional()
  @IsBoolean()
  @Expose()
  @Transform(({ value }: { value: boolean }) => value ?? false)
  error: boolean;

  @ApiProperty({ description: 'Raw output string' })
  @IsOptional()
  @Expose()
  @Transform(({ value }: { value: string }) => value ?? null)
  raw?: string | null;

  @ApiProperty({ required: false, description: RUN_GENERATION_DESCRIPTION })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Expose()
  @Transform(nullAsAbsent)
  runGeneration?: number;

  /**
   * Why the run stopped before it was done, on a result that covers only part
   * of it; absent when complete. Workers send it over gRPC.
   */
  @ApiHideProperty()
  @IsOptional()
  @IsString()
  @Expose()
  partialReason?: string;
}

export class SubdomainResultDto extends BaseResultDto {
  // NOTE: deliberately NO @ValidateNested/@Type here. Asset is a TypeORM
  // persistence entity with only @ApiProperty decorators (no class-validator
  // metadata), so the global ValidationPipe({whitelist:true}) would recurse
  // and strip every field. The REST path must pass the payload through intact,
  // matching the gRPC path (controller.ts builds the DTO via plainToInstance).
  @ApiProperty({ description: 'Discovered subdomains', type: [Asset] })
  @IsArray()
  @Expose()
  payload: Asset[];
}

export class HttpProbeResultDto extends BaseResultDto {
  // See SubdomainResultDto: HttpResponse carries no validator metadata, so
  // whitelist recursion would empty the payload.
  @ApiProperty({ description: 'HTTP probe response' })
  @IsObject()
  @Expose()
  payload: HttpResponse;
}

export class UrlDiscoveryResultDto extends BaseResultDto {
  // See SubdomainResultDto: DiscoveredUrl carries no validator metadata.
  @ApiProperty({ description: 'Discovered URLs', type: [DiscoveredUrl] })
  @IsArray()
  @Expose()
  payload: DiscoveredUrl[];
}

export class PortsResultDto extends BaseResultDto {
  @ApiProperty({ description: 'Open port numbers', type: [Number] })
  @IsArray()
  @IsNumber({}, { each: true })
  @Expose()
  payload: number[];
}

export class VulnerabilitiesResultDto extends BaseResultDto {
  // See SubdomainResultDto: Vulnerability carries no validator metadata.
  @ApiProperty({ description: 'Found vulnerabilities', type: [Vulnerability] })
  @IsArray()
  @Expose()
  payload: Vulnerability[];
}

export class ScreenshotResultDto extends BaseResultDto {
  @ApiProperty({ description: 'Screenshot result data' })
  @IsOptional()
  @Expose()
  payload?: Record<string, unknown>;
}


