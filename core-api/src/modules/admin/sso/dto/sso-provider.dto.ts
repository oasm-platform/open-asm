import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';

export const SSO_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/;
const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/;
const SCOPE_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/;
const CLAIM_PATH_PATTERN = /^[A-Za-z0-9_:/.-]{1,100}$/;

export class CreateSsoProviderDto {
  @ApiProperty({
    description:
      'Identifier in the callback URL (`/api/auth/oauth2/callback/<providerId>`): lowercase letters, digits and dashes. Cannot be changed later',
    example: 'entra',
  })
  @IsString()
  @Matches(SSO_PROVIDER_ID_PATTERN)
  providerId: string;

  @ApiProperty({ description: 'Label of the sign-in button', example: 'Microsoft' })
  @IsString()
  @Length(1, 60)
  name: string;

  @ApiProperty({ enum: SsoProviderType, enumName: 'SsoProviderType' })
  @IsEnum(SsoProviderType)
  type: SsoProviderType;

  @ApiPropertyOptional({
    description: 'Entra ID directory (tenant) id or primary domain. Required for type entra',
    type: String,
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @Matches(TENANT_ID_PATTERN)
  tenantId?: string | null;

  @ApiPropertyOptional({
    description:
      'Issuer URL of the OpenID Connect provider (its discovery document is read from `<issuer>/.well-known/openid-configuration`). Required for every type but entra',
    type: String,
    nullable: true,
    example: 'https://accounts.google.com',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: false })
  issuerUrl?: string | null;

  @ApiProperty({ description: 'OAuth client (application) id' })
  @IsString()
  @Length(1, 255)
  clientId: string;

  @ApiProperty({ description: 'OAuth client secret', writeOnly: true })
  @IsString()
  @Length(1, 2048)
  clientSecret: string;

  @ApiPropertyOptional({
    description: 'Requested scopes; `openid` is always added',
    type: [String],
    default: ['openid', 'profile', 'email'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @Matches(SCOPE_PATTERN, { each: true })
  scopes?: string[];

  @ApiPropertyOptional({ description: 'Show the provider on the sign-in page', default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ description: 'Use PKCE', default: true })
  @IsOptional()
  @IsBoolean()
  pkce?: boolean;

  @ApiPropertyOptional({
    description:
      'Create an account, active at once, for a person signing in for the first time. Separate from the public sign-up setting and its approval queue. Google needs required values (`hd` claim) for this',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  allowSignUp?: boolean;

  @ApiPropertyOptional({
    description:
      'Attach a sign-in to an existing account with the same email address. Only turn on when the provider guarantees the address belongs to the person',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  allowAccountLinking?: boolean;

  @ApiPropertyOptional({
    description: 'Set the platform role (admin or user) from `roleClaim` at every sign-in',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  roleSync?: boolean;

  @ApiPropertyOptional({
    description: 'Claim holding roles or groups; a dotted path reads nested claims (`realm_access.roles`)',
    default: 'roles',
  })
  @IsOptional()
  @IsString()
  @Matches(CLAIM_PATH_PATTERN)
  roleClaim?: string;

  @ApiPropertyOptional({
    description: 'Values of `roleClaim` that make a user an admin; everyone else is a user',
    type: [String],
    example: ['OASM.Admin'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @Length(1, 200, { each: true })
  adminRoleValues?: string[];

  @ApiPropertyOptional({
    description:
      'When not empty, only people with one of these values (or an admin value) in `roleClaim` may sign in, e.g. OASM.User. Works with or without role sync',
    type: [String],
    example: ['OASM.User'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @Length(1, 200, { each: true })
  allowedRoleValues?: string[];
}

export class UpdateSsoProviderDto extends PartialType(
  OmitType(CreateSsoProviderDto, ['providerId', 'clientSecret'] as const),
) {
  @ApiPropertyOptional({
    description: 'New client secret; leave out or empty to keep the stored one',
    writeOnly: true,
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  clientSecret?: string;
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
}
