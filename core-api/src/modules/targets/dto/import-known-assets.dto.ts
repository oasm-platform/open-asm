import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class ImportKnownAssetItemDto {
  @ApiProperty({
    description:
      'Hostname or http(s) URL to add to the target; only names at or below the DOMAIN target are accepted.',
    example: 'app.example.com',
    maxLength: 2048,
  })
  @IsString()
  @MaxLength(2048)
  host: string;

  @ApiPropertyOptional({
    description:
      'Optional known IP for this host. Stored as a known_ip observation and kept when DNS changes or fails.',
    example: '203.0.113.10',
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  ip?: string;
}

export class ImportKnownAssetsDto {
  @ApiProperty({
    type: [ImportKnownAssetItemDto],
    minItems: 1,
    maxItems: 1000,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ImportKnownAssetItemDto)
  items: ImportKnownAssetItemDto[];
}

export class ImportKnownAssetTargetRefDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  value: string;
}

export const IMPORT_KNOWN_ASSET_STATUSES = [
  'created',
  'existing',
  'covered_by_target',
  'rejected',
] as const;

export type ImportKnownAssetStatus = (typeof IMPORT_KNOWN_ASSET_STATUSES)[number];

export class ImportKnownAssetResultDto {
  @ApiProperty({ description: 'Zero-based index of the input item' })
  index: number;

  @ApiProperty({ description: 'Original input text' })
  value: string;

  @ApiPropertyOptional({ description: 'Normalized hostname, when valid' })
  host?: string;

  @ApiPropertyOptional({ description: 'Canonical known IP, when supplied' })
  ip?: string;

  @ApiProperty({ enum: IMPORT_KNOWN_ASSET_STATUSES })
  status: ImportKnownAssetStatus;

  @ApiPropertyOptional()
  assetId?: string;

  @ApiPropertyOptional({
    type: ImportKnownAssetTargetRefDto,
    description: 'Existing target that already covers the hostname',
  })
  target?: ImportKnownAssetTargetRefDto;

  @ApiPropertyOptional({
    description: 'Machine-readable reason for rejected rows',
    enum: [
      'invalid_host',
      'ip_not_allowed',
      'wildcard_not_allowed',
      'outside_target_domain',
      'invalid_ip',
    ],
  })
  reason?: string;
}

export class ImportKnownAssetsSummaryDto {
  @ApiProperty()
  created: number;

  @ApiProperty()
  existing: number;

  @ApiProperty()
  coveredByTarget: number;

  @ApiProperty()
  rejected: number;
}

export class ImportKnownAssetsResponseDto {
  @ApiProperty()
  targetId: string;

  @ApiProperty({ type: [ImportKnownAssetResultDto] })
  results: ImportKnownAssetResultDto[];

  @ApiProperty({ type: ImportKnownAssetsSummaryDto })
  summary: ImportKnownAssetsSummaryDto;
}
