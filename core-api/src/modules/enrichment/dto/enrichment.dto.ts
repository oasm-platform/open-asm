import { EnrichmentTarget } from '@/common/enums/enum';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export enum EnrichmentLookupStatus {
  OK = 'ok',
  NOT_FOUND = 'not_found',
  ERROR = 'error',
}

/** How one provider answered for one value. */
export class EnrichmentSourceResultDto {
  @ApiProperty({ description: 'Provider id, e.g. "nvd"' })
  source: string;

  @ApiProperty({ description: 'Provider display name, e.g. "NIST NVD"' })
  name: string;

  @ApiProperty({ enum: EnrichmentLookupStatus, enumName: 'EnrichmentLookupStatus' })
  status: EnrichmentLookupStatus;

  @ApiPropertyOptional({ description: 'Page of this value at the source' })
  url?: string;

  @ApiPropertyOptional({ description: 'Why the lookup failed' })
  error?: string;

  @ApiProperty({ description: 'When this answer was fetched (it may come from the cache)' })
  fetchedAt: string;
}

export class EnrichmentCredentialDto {
  @ApiProperty({ description: 'The provider does not answer without one' })
  required: boolean;

  @ApiPropertyOptional({ description: 'Where to get one' })
  helpUrl?: string;

  @ApiProperty({ description: 'Whether one is saved (the value is never returned)' })
  configured: boolean;
}

export class EnrichmentProviderDto {
  @ApiProperty({ example: 'nvd' })
  id: string;

  @ApiProperty({ example: 'NIST NVD' })
  name: string;

  @ApiProperty({ description: 'English description; translated in the console when it knows the provider' })
  description: string;

  @ApiProperty()
  homepage: string;

  @ApiProperty()
  enabled: boolean;

  @ApiPropertyOptional({ type: EnrichmentCredentialDto, description: 'Set when the provider takes an API key or token' })
  credential?: EnrichmentCredentialDto;
}

export class EnrichmentTargetDto {
  @ApiProperty({ enum: EnrichmentTarget, enumName: 'EnrichmentTarget' })
  id: EnrichmentTarget;

  @ApiProperty()
  enabled: boolean;

  @ApiProperty({ description: 'How long an answer is reused, in hours' })
  cacheHours: number;

  @ApiProperty({ description: 'Value the Test button looks up', example: 'CVE-2021-44228' })
  sampleValue: string;

  @ApiProperty({ type: [EnrichmentProviderDto], description: 'Every provider of the target, highest priority first' })
  providers: EnrichmentProviderDto[];
}

export class EnrichmentCatalogDto {
  @ApiProperty({ type: [EnrichmentTargetDto] })
  targets: EnrichmentTargetDto[];
}

export class EnrichmentProviderSettingDto {
  @ApiProperty({ example: 'nvd' })
  @IsString()
  @MaxLength(64)
  id: string;

  @ApiProperty()
  @IsBoolean()
  enabled: boolean;
}

/** Fields left out keep their saved value. */
export class UpdateEnrichmentTargetDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ minimum: 1, maximum: 720 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  cacheHours?: number;

  @ApiPropertyOptional({
    type: [EnrichmentProviderSettingDto],
    description: 'Providers in priority order. Unknown ids are dropped; providers left out are appended in their default state.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => EnrichmentProviderSettingDto)
  providers?: EnrichmentProviderSettingDto[];
}

export class SetEnrichmentCredentialDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The API key or token; null removes the saved one. Stored encrypted and never returned.',
  })
  @ValidateIf((_, value) => value !== null)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(512)
  value: string | null;
}

export class TestEnrichmentProviderDto {
  @ApiPropertyOptional({ description: "Value to look up; the target's sample value when left out" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  value?: string;
}

export class TestEnrichmentProviderResponseDto {
  @ApiProperty({ type: EnrichmentSourceResultDto })
  result: EnrichmentSourceResultDto;

  @ApiProperty({ description: 'Round trip in milliseconds' })
  durationMs: number;

  @ApiProperty({ description: 'The value that was looked up' })
  value: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description: "The answer as the target merges it (the target's record shape)",
  })
  record?: Record<string, unknown>;
}

export class GetEnrichmentQueryDto {
  @ApiPropertyOptional({
    description: 'Skip the cache and ask every enabled provider again',
    default: false,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => value === true || value === 'true')
  @IsBoolean()
  refresh?: boolean;
}
