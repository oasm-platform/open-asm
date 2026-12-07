import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { ApiProperty } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  Validate,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { ProxyProtocol } from '../entities/workspace-proxy.entity';
import { isAcceptableProxyHost } from '../proxy-validation';
import {
  PROXY_CRED_MAX_BYTES,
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

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

export class GetManyWorkspaceProxiesQueryDto extends GetManyBaseQueryParams {}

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
