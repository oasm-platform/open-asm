import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { IsIsoDate } from '@/common/decorators/iso-date.decorator';
import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import { TechnologyDetailDTO } from '@/modules/technology/dto/technology-detail.dto';
import { ApiProperty } from '@nestjs/swagger';
import { IsAssetFilter, IsLegacyAssetParam, parseFilterParam } from '../asset-filter';
import type { AssetFilter } from '../asset-filter';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIP,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { AssetTag } from '../entities/asset-tags.entity';
import { HttpResponse } from '../entities/http-response.entity';
import { DnsRecordDto, DnsRecordGroupDto } from './dns-record-group.dto';

export type PickTechnologyDetailDTO = Pick<
  TechnologyDetailDTO,
  'name' | 'version' | 'description' | 'iconUrl' | 'categoryNames'
>;

class HttpResponseDTO extends HttpResponse {
  @ApiProperty()
  techList?: PickTechnologyDetailDTO[];
}

export class GetAssetsResponseDto {
  @ApiProperty()
  @IsUUID()
  id: string;
  @ApiProperty({ required: false, description: 'The host the service runs on (an asset id)' })
  assetId?: string;
  @ApiProperty()
  value: string;
  @ApiProperty()
  targetId: string;
  @ApiProperty({ required: false })
  isPrimary?: boolean;
  @ApiProperty()
  createdAt: Date;
  @ApiProperty()
  updatedAt?: Date;
  @ApiProperty({ type: () => [AssetTag] })
  tags?: AssetTag[];
  @ApiProperty({ required: false })
  dnsRecords?: object;
  @ApiProperty({
    required: false,
    type: () => [DnsRecordGroupDto],
    description:
      'The DNS records grouped by type in display order, each value annotated from the DNS knowledge base. Only set on the single-asset endpoint.',
  })
  dnsRecordGroups?: DnsRecordGroupDto[];
  @ApiProperty()
  ipAddresses?: string[];
  @ApiProperty({
    required: false,
    type: () => [DnsRecordDto],
    description:
      'The IP addresses with their provider and location (annotation kind geo). Only set on the single-asset endpoint.',
  })
  ipAddressDetails?: DnsRecordDto[];
  @ApiProperty({ required: false })
  httpResponses?: HttpResponseDTO;
  @ApiProperty({ required: false })
  port: number;
  @ApiProperty()
  isEnabled?: boolean;
  @ApiProperty({ required: false })
  screenshotPath?: string | null;
  @ApiProperty({
    required: false,
    description:
      'Found by the latest finished scan of its kind on this target (badged as new)',
  })
  isNew?: boolean;
}

export class GetAssetsQueryDto extends GetManyBaseQueryParams {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsSafeText()
  value?: string;

  @ApiProperty({
    required: false,
    isArray: true,
  })
  @IsUUID(4, { each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  targetIds?: string[];

  @ApiProperty({
    required: false,
  })
  @IsIP(undefined, { each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  ipAddresses?: string[];

  @ApiProperty({
    required: false,
  })
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  ports?: string[];

  @ApiProperty({
    required: false,
  })
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  hosts?: string[];

  @ApiProperty({
    required: false,
  })
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  techs?: string[];

  @ApiProperty({
    required: false,
  })
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  statusCodes?: string[];

  @ApiProperty({
    required: false,
  })
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  tlsHosts?: string[];

  @ApiProperty({
    required: false,
  })
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }: { value: string | string[] }): string[] =>
    Array.isArray(value) ? value : [value],
  )
  @IsSafeText({ each: true })
  @IsLegacyAssetParam()
  urls?: string[];

  @ApiProperty({
    required: false,
    type: String,
    description:
      'JSON filter tree, e.g. {"logic":"and","items":[{"field":"host","op":"contains","value":"api"},{"logic":"or","conditions":[{"field":"port","op":"in","value":["80","443"]},{"field":"ip","op":"inSubnet","value":["10.0.0.0/8"]}]}]}. Fields: host, port, ip, country (ISO 3166-1 alpha-2 code of an asset IP; ops eq, neq, in, notIn), tech, url, title (page title of the latest HTTP response), statusCode, tlsHost, tag, project, isNew, hasServices (eq true|false: the host has at least one service), created (ops gt, gte, lt, lte with an ISO-8601 date or datetime such as 2026-01-31 or 2026-01-31T23:59:59.999Z: the creation time of the row each list is about, an exact instant). Ops: eq, neq, contains, notContains, in, notIn, inSubnet, exists, missing (no value; only for ip, country, tech, url, title, tlsHost, tag, project: the asset has / has no value).',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => parseFilterParam(value))
  @IsAssetFilter()
  filter?: AssetFilter;

  @ApiProperty({ required: false, description: 'Filter assets created on or after this date (YYYY-MM-DD; a date-time is accepted too)' })
  @IsOptional()
  @IsIsoDate()
  startDate?: string;

  @ApiProperty({ required: false, description: 'Filter assets created on or before this date, the whole day included (YYYY-MM-DD; a date-time is the instant it names)' })
  @IsOptional()
  @IsIsoDate()
  endDate?: string;

  @ApiProperty({
    required: false,
    description:
      'Only rows the latest finished scan of their target found (the ones badged as new)',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined ? undefined : value === true || value === 'true',
  )
  @IsBoolean()
  isNew?: boolean;
}
