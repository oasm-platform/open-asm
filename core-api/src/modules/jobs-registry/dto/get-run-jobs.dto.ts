import { IdQueryParamDto } from '@/common/dtos/id-query-param.dto';
import { parseFilterParam } from '@/common/utils/filter-tree';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { IsJobFilter, type JobFilter } from '../job-filter';

export const RUN_JOBS_DEFAULT_LIMIT = 50;
export const RUN_JOBS_MAX_LIMIT = 100;

export class GetRunJobsQueryDto {
  @ApiPropertyOptional({
    description:
      'Opaque keyset cursor; page forward with the nextCursor of the previous response',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: RUN_JOBS_MAX_LIMIT,
    default: RUN_JOBS_DEFAULT_LIMIT,
    description: 'Page size',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(RUN_JOBS_MAX_LIMIT)
  limit?: number;

  @ApiProperty({
    required: false,
    type: String,
    description:
      'JSON filter tree, e.g. {"logic":"and","items":[{"field":"status","op":"in","value":["failed","cancelled"]},{"field":"host","op":"contains","value":"example"}]}. Fields: status (pending|in_progress|completed|failed|cancelled|skipped), tool (tool slug), host (asset value), service (service value), category (subdomains|http_probe|ports_scanner|vulnerabilities|screenshot|url_discovery), error (eq true|false: the job has at least one error log), updated (last update). Ops: eq, neq, in, notIn (status, tool, host, service, category), contains, notContains (host, service), exists, missing (tool), eq (error), gt, gte, lt, lte (updated, ISO-8601 date or datetime).',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => parseFilterParam(value))
  @IsJobFilter()
  filter?: JobFilter;
}

export class RunJobParamsDto extends IdQueryParamDto {
  @ApiProperty({ description: 'The id of the job' })
  @IsUUID()
  jobId: string;
}
