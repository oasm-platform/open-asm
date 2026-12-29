import { isIpOrCidr } from '@/common/utils/ip-range.util';
import {
  PresignUploadRequestDto,
  PresignUploadResponseDto,
} from '@/modules/storage/dto/presign-storage.dto';
import {
  EMAIL_TEMPLATE_EVENT_KEYS,
  EmailTemplateEvent,
} from '../email-template.events';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import type { ValidatorConstraintInterface } from 'class-validator';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
} from 'class-validator';

export const EMAIL_TEMPLATES_MAX = EMAIL_TEMPLATE_EVENT_KEYS.length;
export const EMAIL_TEMPLATE_BODY_MAX_LENGTH = 200_000;

/**
 * Response DTO for system configuration
 */
export class SystemConfigResponseDto {
  @ApiProperty({ description: 'System name' })
  name: string;

  @ApiProperty({ description: 'Path to system logo', nullable: true })
  logoPath?: string | null;
}

/**
 * DTO for updating system configuration
 */
export class UpdateSystemConfigDto {
  @ApiPropertyOptional({ description: 'System name' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Path to system logo' })
  @IsOptional()
  @IsString()
  logoPath?: string | null;
}

/** Account settings (`settings.auth`) */
export class AuthSettingsDto {
  @ApiPropertyOptional({
    description: 'Let anyone create an account through public sign-up',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  allowSignUp?: boolean;
}

export const ADMIN_ALLOWED_IPS_MAX = 100;

@ValidatorConstraint({ name: 'isIpOrCidr' })
class IsIpOrCidrConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && isIpOrCidr(value.trim());
  }

  defaultMessage(): string {
    return 'each value in allowedIps must be an IP address or CIDR range';
  }
}

/** Who may reach the admin console and `/admin/*` APIs (`settings.adminAccess`) */
export class AdminAccessSettingsDto {
  @ApiPropertyOptional({
    description:
      'IP addresses or CIDR ranges allowed to use the admin console and APIs. Empty allows every IP.',
    type: [String],
    example: ['203.0.113.7', '10.0.0.0/8'],
    default: [],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(ADMIN_ALLOWED_IPS_MAX)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  @Validate(IsIpOrCidrConstraint, { each: true })
  allowedIps?: string[];
}

/**
 * Mail service presets. Every one is sent over SMTP; the provider only tells
 * the console which host, port and username to fill in.
 */
export enum MailProvider {
  SMTP = 'smtp',
  RESEND = 'resend',
  SENDGRID = 'sendgrid',
  POSTMARK = 'postmark',
  MAILGUN = 'mailgun',
  SES = 'ses',
  BREVO = 'brevo',
  GMAIL = 'gmail',
}

/** Outgoing mail server (`settings.mailServer`), used for verification emails */
export class MailServerSettingsDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    enum: MailProvider,
    enumName: 'MailProvider',
    default: MailProvider.SMTP,
  })
  @IsOptional()
  @IsEnum(MailProvider)
  provider?: MailProvider;

  @ApiPropertyOptional({ example: 'smtp.example.com' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  host?: string;

  @ApiPropertyOptional({ example: 587, default: 587 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  @ApiPropertyOptional({
    description: 'Implicit TLS, usually port 465; off means STARTTLS',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  secure?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  username?: string;

  @ApiPropertyOptional({
    description:
      'Write-only password or API key, stored encrypted. Leave out or empty to keep the saved one.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  password?: string;

  @ApiPropertyOptional({
    description: 'Read-only: whether a password is saved',
  })
  hasPassword?: boolean;

  @ApiPropertyOptional({ example: 'no-reply@example.com' })
  @ValidateIf((dto: MailServerSettingsDto) => !!dto.fromEmail)
  @IsEmail()
  fromEmail?: string;

  @ApiPropertyOptional({ description: 'Defaults to the system name' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  fromName?: string;
}

/** The CVE database (`settings.cveIntelligence`, cve-intelligence module) */
export class CveIntelligenceSettingsDto {
  @ApiPropertyOptional({
    description:
      'Sync the CVE sources and show their data on findings. While off, no request goes out.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/**
 * Admin-authored override for an auth email event. `{{variable}}`
 * placeholders must come from that event's fixed variable list.
 */
export class EmailTemplateDto {
  @ApiProperty({
    enum: EmailTemplateEvent,
    enumName: 'EmailTemplateEvent',
    example: EmailTemplateEvent.VERIFICATION,
  })
  @IsEnum(EmailTemplateEvent)
  event: EmailTemplateEvent;

  @ApiProperty({ example: 'Verify your email for {{brandName}}' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  subject: string;

  @ApiProperty({
    description: 'HTML body; {{variable}} placeholders are replaced on render',
  })
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_BODY_MAX_LENGTH)
  body: string;
}

/** Custom email templates (`settings.emailTemplates`) */
export class EmailTemplatesSettingsDto {
  @ApiPropertyOptional({ type: [EmailTemplateDto], default: [] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(EMAIL_TEMPLATES_MAX)
  @ValidateNested({ each: true })
  @Type(() => EmailTemplateDto)
  templates?: EmailTemplateDto[];
}

export class SendEmailTemplateTestDto {
  @ApiProperty({
    enum: EmailTemplateEvent,
    enumName: 'EmailTemplateEvent',
    example: EmailTemplateEvent.VERIFICATION,
  })
  @IsEnum(EmailTemplateEvent)
  event: EmailTemplateEvent;

  @ApiProperty({ example: 'admin@example.com' })
  @IsEmail()
  to: string;

  @ApiProperty({ example: 'Verify your email for {{brandName}}' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  subject: string;

  @ApiProperty({
    description: 'HTML body; sample event values fill {{variable}} placeholders',
  })
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_BODY_MAX_LENGTH)
  body: string;
}

export class EmailTemplateVariableDto {
  @ApiProperty({ example: 'userName' })
  name: string;

  @ApiProperty({ example: 'Ada Lovelace' })
  sample: string;
}

export class EmailTemplateEventDto {
  @ApiProperty({
    enum: EmailTemplateEvent,
    enumName: 'EmailTemplateEvent',
  })
  event: EmailTemplateEvent;

  @ApiProperty({
    description: 'Template shown when no custom override is saved',
  })
  defaultSubject: string;

  @ApiProperty({
    description: 'HTML body shown when no custom override is saved',
  })
  defaultBody: string;

  @ApiProperty({ type: [EmailTemplateVariableDto] })
  variables: EmailTemplateVariableDto[];
}

export class EmailTemplateEventsResponseDto {
  @ApiProperty({ type: [EmailTemplateEventDto] })
  events: EmailTemplateEventDto[];
}

export class EmailImagePresignResponseDto extends PresignUploadResponseDto {
  @ApiProperty({
    description:
      'URL to embed in the email HTML; relative values resolve against the console origin',
  })
  url: string;
}

/**
 * Feature settings, one optional nested DTO per section. Adding a section
 * needs only a property here (`@ValidateNested()` + `@Type()`) and its
 * defaults in SystemConfigsService — no migration.
 */
export class SystemSettingsDto {
  @ApiPropertyOptional({ type: () => AuthSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => AuthSettingsDto)
  auth?: AuthSettingsDto;

  @ApiPropertyOptional({ type: () => AdminAccessSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => AdminAccessSettingsDto)
  adminAccess?: AdminAccessSettingsDto;

  @ApiPropertyOptional({ type: () => MailServerSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => MailServerSettingsDto)
  mailServer?: MailServerSettingsDto;

  @ApiPropertyOptional({ type: () => EmailTemplatesSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EmailTemplatesSettingsDto)
  emailTemplates?: EmailTemplatesSettingsDto;

  @ApiPropertyOptional({ type: () => CveIntelligenceSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CveIntelligenceSettingsDto)
  cveIntelligence?: CveIntelligenceSettingsDto;
}

export class SendTestMailDto {
  @ApiProperty({ example: 'admin@example.com' })
  @IsEmail()
  to: string;
}

export class LogoPresignRequestDto extends OmitType(PresignUploadRequestDto, [
  'bucket',
] as const) {}

export class LogoPresignResponseDto extends OmitType(PresignUploadResponseDto, [
  'contentType',
] as const) {}

export class ConfirmLogoRequestDto {
  @ApiProperty({
    example: 'logo-1a2b3c.png',
    description: 'Object key returned by the logo presign endpoint',
  })
  @IsString()
  @IsNotEmpty()
  key: string;
}
