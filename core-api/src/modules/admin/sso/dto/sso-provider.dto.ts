import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsObject, IsOptional } from 'class-validator';

const CONFIG_DESCRIPTION =
  'The provider\'s settings. The fields and their rules are the JSON Schema of `type` from `GET /admin/sso-providers/schemas`, which the console renders its form from and this endpoint validates against';

export class CreateSsoProviderDto {
  @ApiProperty({ enum: SsoProviderType, enumName: 'SsoProviderType' })
  @IsEnum(SsoProviderType)
  type: SsoProviderType;

  @ApiProperty({
    description: CONFIG_DESCRIPTION,
    type: 'object',
    additionalProperties: true,
    example: {
      providerId: 'entra',
      name: 'Microsoft',
      tenantId: 'contoso.onmicrosoft.com',
      clientId: '00000000-0000-0000-0000-000000000000',
      clientSecret: '...',
    },
  })
  @IsObject()
  config: Record<string, unknown>;
}

export class UpdateSsoProviderDto {
  @ApiPropertyOptional({
    enum: SsoProviderType,
    enumName: 'SsoProviderType',
    description:
      'Left out keeps the current type. It cannot change once people have signed in',
  })
  @IsOptional()
  @IsEnum(SsoProviderType)
  type?: SsoProviderType;

  @ApiProperty({
    description: `${CONFIG_DESCRIPTION}. Only the fields to change are needed; \`providerId\` cannot change, and an empty \`clientSecret\` keeps the stored one`,
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  config: Record<string, unknown>;
}

/** The JSON Schema union of all provider types */
export class SsoSchemasResponseDto {
  @ApiProperty({
    description:
      'JSON Schema (Draft 2020-12) with oneOf discriminated union by `type`',
    type: 'object',
    additionalProperties: true,
  })
  schema: Record<string, unknown>;
}

export class SsoProviderResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  providerId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: SsoProviderType, enumName: 'SsoProviderType' })
  type: SsoProviderType;

  @ApiProperty({ type: String, nullable: true })
  tenantId: string | null;

  @ApiProperty({ type: String, nullable: true })
  issuerUrl: string | null;

  @ApiProperty()
  clientId: string;

  @ApiProperty({ description: 'Whether a client secret is stored; it is never returned' })
  hasClientSecret: boolean;

  @ApiProperty({ type: [String] })
  scopes: string[];

  @ApiProperty()
  enabled: boolean;

  @ApiProperty()
  pkce: boolean;

  @ApiProperty()
  allowSignUp: boolean;

  @ApiProperty()
  allowAccountLinking: boolean;

  @ApiProperty()
  roleSync: boolean;

  @ApiProperty()
  roleClaim: string;

  @ApiProperty({ type: [String] })
  adminRoleValues: string[];

  @ApiProperty({ type: [String] })
  allowedRoleValues: string[];

  @ApiProperty({
    description: 'Storage path of the uploaded logo (`system/<key>`), if any',
    type: String,
    nullable: true,
  })
  logoPath: string | null;

  @ApiProperty({
    description: 'URL of the uploaded logo, for display',
    type: String,
    nullable: true,
  })
  logoUrl: string | null;

  @ApiProperty({
    description:
      'Redirect URI to register at the provider. Null when BASE_URL is not set: the console then builds it from its own address',
    type: String,
    nullable: true,
  })
  callbackUrl: string | null;

  @ApiProperty({ description: 'Path of the callback below the public URL' })
  callbackPath: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

/** What the sign-in page needs to show a provider's button */
export class PublicSsoProviderDto {
  @ApiProperty()
  providerId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: SsoProviderType, enumName: 'SsoProviderType' })
  type: SsoProviderType;

  @ApiProperty({
    description: 'URL of the uploaded logo; the type\'s own logo is used when null',
    type: String,
    nullable: true,
  })
  logoUrl: string | null;
}

export class SsoLogoConfirmResponseDto {
  @ApiProperty({
    description: 'Value for `logoPath` in the provider config',
    example: 'system/sso-logo-123e4567-e89b-12d3-a456-426614174000.png',
  })
  path: string;

  @ApiProperty({ description: 'URL to preview the logo' })
  url: string;
}
