import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { ProxyProtocol } from '../entities/workspace-proxy.entity';
import {
  isAcceptableProxyHost,
  PROXY_HEADER_NAME,
  PROXY_HEADER_VALUE,
} from '../proxy-validation';
import {
  MAX_PROXIES_PER_WORKSPACE,
  PROXY_CRED_MAX_BYTES,
  PROXY_HEADERS_MAX,
  PROXY_HOST_MAX,
  PROXY_NAME_MAX,
} from '../workspace-proxy.constants';

@ValidatorConstraint({ name: 'isAcceptableProxyHost', async: false })
export class IsAcceptableProxyHostConstraint
  implements ValidatorConstraintInterface
{
  validate(value: unknown): boolean {
    return typeof value === 'string' && isAcceptableProxyHost(value);
  }

  defaultMessage(): string {
    return 'host must be a public hostname or IP address without brackets, port or path';
  }
}

export function IsAcceptableProxyHost(): PropertyDecorator {
  return Validate(IsAcceptableProxyHostConstraint);
}

export class ProxyHeaderDto {
  @ApiProperty({ example: 'X-Session-Id' })
  @IsString()
  @Matches(PROXY_HEADER_NAME, {
    message:
      'name must be an HTTP header name other than Host, Proxy-Authorization, Proxy-Connection, Content-Length, Transfer-Encoding or hop-by-hop headers',
  })
  name: string;

  @ApiProperty({
    required: false,
    writeOnly: true,
    description:
      'Required when creating. On update, omit it to keep the stored value of the header with this name',
  })
  @IsOptional()
  @IsString()
  @Matches(PROXY_HEADER_VALUE, {
    message: 'value must be at most 1024 characters without control characters',
  })
  value?: string;
}

// Shared by create and update: the list replaces the stored one
const ProxyHeaders = () =>
  applyDecorators(
    ApiProperty({
      type: [ProxyHeaderDto],
      required: false,
      maxItems: PROXY_HEADERS_MAX,
      description:
        'Headers sent on the CONNECT to an HTTP or HTTPS proxy (not SOCKS5). Replaces the stored list; [] removes them. Values are write-only',
    }),
    IsOptional(),
    IsArray(),
    ArrayMaxSize(PROXY_HEADERS_MAX),
    ValidateNested({ each: true }),
    Type(() => ProxyHeaderDto),
  );

// Lengths are in characters here; credentialProblem enforces the byte limit
export class CreateWorkspaceProxyDto {
  @ApiProperty({ example: 'Office egress', maxLength: PROXY_NAME_MAX })
  @IsString()
  @Length(1, PROXY_NAME_MAX)
  name: string;

  @ApiProperty({ enum: ProxyProtocol, example: ProxyProtocol.HTTP })
  @IsEnum(ProxyProtocol)
  protocol: ProxyProtocol;

  @ApiProperty({
    example: 'proxy.example.com',
    description: 'Hostname or IP literal, without brackets, port or path',
    maxLength: PROXY_HOST_MAX,
  })
  @IsString()
  @IsAcceptableProxyHost()
  host: string;

  @ApiProperty({ example: 8080, minimum: 1, maximum: 65535 })
  @IsInt()
  @Min(1)
  @Max(65535)
  port: number;

  @ApiProperty({
    required: false,
    writeOnly: true,
    maxLength: PROXY_CRED_MAX_BYTES,
    description: 'Set together with password',
  })
  @IsOptional()
  @IsString()
  @Length(1, PROXY_CRED_MAX_BYTES)
  username?: string;

  @ApiProperty({
    required: false,
    writeOnly: true,
    maxLength: PROXY_CRED_MAX_BYTES,
    description: 'Set together with username',
  })
  @IsOptional()
  @IsString()
  @Length(1, PROXY_CRED_MAX_BYTES)
  password?: string;

  @ProxyHeaders()
  headers?: ProxyHeaderDto[];
}

export class UpdateWorkspaceProxyDto {
  @ApiProperty({ required: false, maxLength: PROXY_NAME_MAX })
  @IsOptional()
  @IsString()
  @Length(1, PROXY_NAME_MAX)
  name?: string;

  @ApiProperty({ required: false, enum: ProxyProtocol })
  @IsOptional()
  @IsEnum(ProxyProtocol)
  protocol?: ProxyProtocol;

  @ApiProperty({ required: false, maxLength: PROXY_HOST_MAX })
  @IsOptional()
  @IsString()
  @IsAcceptableProxyHost()
  host?: string;

  @ApiProperty({ required: false, minimum: 1, maximum: 65535 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  @ApiProperty({
    required: false,
    writeOnly: true,
    maxLength: PROXY_CRED_MAX_BYTES,
    description: 'Omit to keep the stored credentials',
  })
  @IsOptional()
  @IsString()
  @Length(1, PROXY_CRED_MAX_BYTES)
  username?: string;

  @ApiProperty({
    required: false,
    writeOnly: true,
    maxLength: PROXY_CRED_MAX_BYTES,
    description: 'Omit to keep the stored credentials',
  })
  @IsOptional()
  @IsString()
  @Length(1, PROXY_CRED_MAX_BYTES)
  password?: string;

  @ApiProperty({
    required: false,
    description: 'Remove the stored username and password',
  })
  @IsOptional()
  @IsBoolean()
  clearCredentials?: boolean;

  @ProxyHeaders()
  headers?: ProxyHeaderDto[];
}

export class WorkspaceProxyResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ example: 'Office egress' })
  name: string;

  @ApiProperty({ enum: ProxyProtocol, example: ProxyProtocol.HTTP })
  protocol: ProxyProtocol;

  @ApiProperty({ example: 'proxy.example.com' })
  host: string;

  @ApiProperty({ example: 8080 })
  port: number;

  @ApiProperty()
  enabled: boolean;

  @ApiProperty({ description: 'Whether a username and password are stored' })
  hasCredentials: boolean;

  @ApiProperty({
    type: [String],
    description: 'Names of the stored headers; their values are never returned',
  })
  headerNames: string[];

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

export class GetManyWorkspaceProxiesQueryDto extends GetManyBaseQueryParams {}

// Entries are not validated by the pipe: one bad entry must not fail the
// others, so the service checks each against CreateWorkspaceProxyDto
export class ImportWorkspaceProxiesDto {
  @ApiProperty({
    type: 'array',
    items: { type: 'object' },
    minItems: 1,
    maxItems: MAX_PROXIES_PER_WORKSPACE,
    description:
      'Proxies shaped like the create body. Each is created disabled and on its own',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PROXIES_PER_WORKSPACE)
  proxies: unknown[];
}

export enum ImportProxyStatus {
  CREATED = 'created',
  FAILED = 'failed',
}

export class ImportWorkspaceProxyResultDto {
  @ApiProperty({ description: 'Position of the entry in the request' })
  index: number;

  @ApiProperty({ enum: ImportProxyStatus })
  status: ImportProxyStatus;

  @ApiProperty({ required: false })
  name?: string;

  @ApiProperty({ required: false, type: WorkspaceProxyResponseDto })
  proxy?: WorkspaceProxyResponseDto;

  @ApiProperty({ required: false })
  error?: string;
}

export class ImportWorkspaceProxiesResultDto {
  @ApiProperty()
  createdCount: number;

  @ApiProperty()
  failedCount: number;

  @ApiProperty({ type: [ImportWorkspaceProxyResultDto] })
  results: ImportWorkspaceProxyResultDto[];
}

export class WorkspaceProxySupportDto {
  @ApiProperty({ description: 'Number of enabled proxies in the workspace' })
  enabledCount: number;

  @ApiProperty({
    type: [String],
    description: 'Tools that cannot route through the workspace proxies',
  })
  unsupportedTools: string[];

  @ApiProperty({
    description: 'Online workers able to apply the workspace proxies',
  })
  eligibleWorkerCount: number;
}
