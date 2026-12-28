import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { CronSchedule, JobStatus } from '@/common/enums/enum';
import { ScanStatus, TargetScopeType } from '@/modules/targets/enums/target.enums';
import { ApiProperty, PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { Target, TargetType } from '../entities/target.entity';
import { TargetSourceDto } from '../target-source.dto';
import { TargetExportField, TargetExportFormat } from '../targets-export';
import { SeverityCountsDto } from '@/modules/projects/dto/project-assets.dto';
import { ScanProgressDto, TargetProjectRefDto } from './target-overview.dto';

export class GitOrgTargetSettingsDto {
  @ApiProperty({
    required: false,
    default: false,
    description: 'Scan archived repositories',
  })
  @IsOptional()
  @IsBoolean()
  includeArchived?: boolean;

  @ApiProperty({
    required: false,
    default: false,
    description: 'Scan forks',
  })
  @IsOptional()
  @IsBoolean()
  includeForks?: boolean;
}

export class CreateTargetDto {
  @ApiProperty({
    example: 'example.com',
    description:
      'The target value: domain, IP address, CIDR notation, or for GIT_ORG `<host>/<owner>` (e.g. github.com/acme)',
  })
  @IsString()
  value: string;

  @ApiProperty({
    required: false,
    description:
      'GIT_ORG only (required there): the SOURCE_CODE integration that syncs the repositories',
  })
  @IsOptional()
  @IsUUID()
  integrationId?: string;

  @ApiProperty({ required: false, type: GitOrgTargetSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => GitOrgTargetSettingsDto)
  settings?: GitOrgTargetSettingsDto;

  @ApiProperty({
    enum: TargetType,
    enumName: 'TargetType',
    description: 'The type of target (DOMAIN, CIDR, IP, or GIT_ORG)',
    example: TargetType.DOMAIN,
    required: false,
    default: TargetType.DOMAIN,
  })
  @IsEnum(TargetType)
  @IsOptional()
  type?: TargetType = TargetType.DOMAIN;
}

/**
 * DTO for creating multiple targets in a single request
 */
export class CreateMultipleTargetsDto {
  @ApiProperty({
    description:
      'Array of target values to create. Supports DOMAIN (root domain), CIDR (/24 to /32 range, must not overlap another CIDR target), and IP (single IP address) types.',
    type: [CreateTargetDto],
    example: [
      { value: 'example.com', type: 'DOMAIN' },
      { value: '192.168.1.0/24', type: 'CIDR' },
      { value: '8.8.8.8', type: 'IP' },
    ],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateTargetDto)
  targets: CreateTargetDto[];
}

/**
 * DTO representing the result of a bulk target creation operation
 */
export class BulkTargetResultDto {
  @ApiProperty({
    description: 'List of successfully created targets',
    type: [Target],
  })
  created: Target[];

  @ApiProperty({
    description: 'List of target values that were skipped (already exist)',
    example: ['existing.com', 'duplicate.com'],
  })
  skipped: string[];

  @ApiProperty({
    description: 'Total number of targets requested to create',
    example: 10,
  })
  @IsInt()
  totalRequested: number;

  @ApiProperty({
    description: 'Total number of targets successfully created',
    example: 8,
  })
  @IsInt()
  totalCreated: number;

  @ApiProperty({
    description: 'Total number of targets skipped (duplicates)',
    example: 2,
  })
  @IsInt()
  totalSkipped: number;
}

export class GetManyTargetResponseDto {
  @ApiProperty()
  @IsUUID('4')
  id: string;

  @ApiProperty()
  value: string;

  @ApiProperty({ enum: TargetType, enumName: 'TargetType' })
  type: TargetType;

  @ApiProperty({ type: TargetSourceDto })
  source: TargetSourceDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'GitHub org: owner avatar. Domain/IP: favicon of the asset matching the target value. Null when none.',
  })
  logo: string | null;

  @ApiProperty()
  reScanCount: number;

  @ApiProperty({ enum: CronSchedule })
  scanSchedule: CronSchedule;

  @ApiProperty({ enum: ScanStatus, example: ScanStatus.DONE })
  status?: ScanStatus;

  @ApiProperty({ example: 100 })
  totalAssetServices: number;

  @ApiProperty({
    example: 12,
    description: 'Enabled assets — for a GIT_ORG target, scanned repositories',
  })
  totalAssets: number;

  @ApiProperty({ type: String, nullable: true, required: false })
  integrationId?: string | null;

  @ApiProperty()
  duration: number;

  @ApiProperty()
  lastDiscoveredAt: Date;

  @ApiProperty()
  internalNetworkId: string;

  @ApiProperty({ type: () => SeverityCountsDto, required: false })
  openVulnerabilities?: SeverityCountsDto;

  @ApiProperty({
    type: () => ScanProgressDto,
    required: false,
    nullable: true,
    description: 'Jobs of the runs still going on the target; null when idle',
  })
  scanProgress?: ScanProgressDto | null;

  @ApiProperty({ type: Date, required: false, nullable: true })
  nextScanAt?: Date | null;

  @ApiProperty({ type: () => [TargetProjectRefDto], required: false })
  projects?: TargetProjectRefDto[];
}

const toOptionalBoolean = ({ value }: { value: unknown }) =>
  value === undefined ? undefined : value === true || value === 'true';

/**
 * `?fields=a,b&fields=c` as [a, b, c], without repeats; empty means not given.
 * The query parser turns a parameter repeated more than 20 times into an
 * object with index keys, and there are more fields than that.
 */
const toFieldList = ({ value }: { value: unknown }): unknown => {
  if (value === undefined) return undefined;
  const values: unknown[] =
    typeof value === 'object' && value !== null
      ? Object.values(value)
      : [value];
  const parts = values.flatMap(
    (part: unknown) =>
      typeof part === 'string'
        ? part.split(',').map((field) => field.trim()).filter(Boolean)
        : [part],
  );
  return parts.length > 0 ? [...new Set(parts)] : undefined;
};

export class GetManyWorkspaceQueryParamsDto extends GetManyBaseQueryParams {
  @ApiProperty({
    required: false,
    description: 'Only targets with an open critical vulnerability',
  })
  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  hasCritical?: boolean;

  @ApiProperty({
    required: false,
    description: 'Only targets not discovered in the last 30 days',
  })
  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  stale?: boolean;

  @ApiProperty({ required: false })
  @IsString()
  @IsOptional()
  value?: string;

  @ApiProperty({
    required: false,
    enum: TargetType,
    enumName: 'TargetType',
    description: 'Filter by target type (DOMAIN, CIDR, or IP)',
  })
  @IsEnum(TargetType)
  @IsOptional()
  type?: TargetType;

  @ApiProperty({
    required: false,
    enum: JobStatus,
    enumName: 'JobStatus',
    description:
      'Filter by scan status (pending, in_progress, completed, failed, cancelled)',
  })
  @IsEnum(JobStatus)
  @IsOptional()
  status?: JobStatus;

  @ApiProperty({
    required: false,
    enum: TargetScopeType,
    enumName: 'TargetScopeType',
    description: 'Filter by target scope (INTERNAL or EXTERNAL)',
  })
  @IsEnum(TargetScopeType)
  @IsOptional()
  scope?: TargetScopeType;
}

/** The filters of the target list, without its paging and sorting. */
export class TargetFiltersQueryDto extends PickType(
  GetManyWorkspaceQueryParamsDto,
  ['value', 'type', 'status', 'scope', 'hasCritical', 'stale'] as const,
) {}

export class ExportTargetsQueryDto extends TargetFiltersQueryDto {
  @ApiProperty({
    required: false,
    enum: TargetExportFormat,
    enumName: 'TargetExportFormat',
    default: TargetExportFormat.CSV,
    description:
      'csv, json, or txt (target values only, one per line; ignores `fields`)',
  })
  @IsOptional()
  @IsEnum(TargetExportFormat)
  format?: TargetExportFormat;

  @ApiProperty({
    required: false,
    enum: TargetExportField,
    enumName: 'TargetExportField',
    isArray: true,
    description:
      'Fields to export, in this order. Repeat the parameter or separate them with commas. Default: value, type, lastDiscoveredAt, createdAt.',
  })
  @IsOptional()
  @Transform(toFieldList)
  @IsArray()
  @IsEnum(TargetExportField, { each: true })
  fields?: TargetExportField[];
}

export class UpdateTargetDto {
  @ApiProperty({ enum: CronSchedule, required: false })
  @IsString()
  @IsEnum(CronSchedule)
  @IsOptional()
  scanSchedule?: CronSchedule;

  @ApiProperty({
    required: false,
    type: GitOrgTargetSettingsDto,
    description: 'GIT_ORG only. Applied by a repository sync started right away.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => GitOrgTargetSettingsDto)
  settings?: GitOrgTargetSettingsDto;
}

export class GetTargetRepositoriesQueryDto extends GetManyBaseQueryParams {
  @ApiProperty({
    required: false,
    description: 'true → only scanned repositories, false → only skipped ones',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined ? undefined : value === true || value === 'true',
  )
  @IsBoolean()
  isEnabled?: boolean;
}

/** A repository of a GIT_ORG target (one of its assets). */
export class TargetRepositoryDto {
  @ApiProperty({ description: 'Asset id' })
  id: string;

  @ApiProperty({ example: 'github.com/acme/web' })
  value: string;

  @ApiProperty({ description: 'False when skipped (archived/fork) or gone' })
  isEnabled: boolean;

  @ApiProperty({ example: 'acme/web' })
  fullName: string;

  @ApiProperty({ example: 'https://github.com/acme/web' })
  url: string;

  @ApiProperty({ type: String, nullable: true })
  defaultBranch: string | null;

  @ApiProperty()
  private: boolean;

  @ApiProperty()
  archived: boolean;

  @ApiProperty()
  fork: boolean;

  @ApiProperty({ type: String, nullable: true, format: 'date-time' })
  pushedAt: string | null;

  @ApiProperty()
  createdAt: Date;
}
