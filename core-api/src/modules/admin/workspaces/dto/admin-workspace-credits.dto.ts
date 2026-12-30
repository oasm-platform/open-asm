import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import {
  CreditBalanceDto,
  CreditGrantDto,
  CreditTransactionDto,
  toIsoDate,
} from '@/modules/workspace-credits/dto/workspace-credits.dto';
import type { CreditMetadata } from '@/modules/workspace-credits/workspace-credits.port';
import { IdQueryParamDto } from '@/common/dtos/id-query-param.dto';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsDate,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';

const MAX_GRANT_AMOUNT = 1_000_000_000;
const MAX_REASON_LENGTH = 500;
/** Marks the keys admins choose, so they never meet the system's own. */
export const ADMIN_IDEMPOTENCY_PREFIX = 'admin:';
/** The column holds 200 characters, the prefix included. */
const MAX_ADMIN_KEY_LENGTH = 200 - ADMIN_IDEMPOTENCY_PREFIX.length;

const ONE_EXPIRY = 'Provide exactly one of expiresAt or expiresInDays';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateCreditGrantDto {
  @ApiProperty({ example: 1000, minimum: 1, maximum: MAX_GRANT_AMOUNT })
  @IsInt()
  @Min(1)
  @Max(MAX_GRANT_AMOUNT)
  amount: number;

  @ApiProperty({
    maxLength: MAX_REASON_LENGTH,
    description: 'Why the credits are given; members of the workspace see it',
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @IsSafeText({ max: MAX_REASON_LENGTH })
  reason: string;

  @ApiProperty({
    maxLength: MAX_ADMIN_KEY_LENGTH,
    description: 'Sending the same key again grants nothing more',
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @IsSafeText({ max: MAX_ADMIN_KEY_LENGTH })
  idempotencyKey: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    required: false,
    description: 'Defaults to now',
  })
  @IsOptional()
  @Transform(toIsoDate)
  @IsDate()
  startsAt?: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    required: false,
    description: `${ONE_EXPIRY}`,
  })
  // Validated too when both are absent, which is how a missing expiry fails
  @ValidateIf(
    (dto: CreateCreditGrantDto) =>
      dto.expiresAt !== undefined || dto.expiresInDays === undefined,
  )
  @Transform(toIsoDate)
  @IsDate({ message: ONE_EXPIRY })
  expiresAt?: Date;

  @ApiProperty({
    required: false,
    minimum: 1,
    example: 180,
    description: `${ONE_EXPIRY}`,
  })
  @ValidateIf((dto: CreateCreditGrantDto) => dto.expiresInDays !== undefined)
  @IsInt()
  @Min(1)
  @ValidateBy(
    {
      name: 'onlyExpiry',
      validator: {
        validate: (_, args) =>
          (args?.object as CreateCreditGrantDto).expiresAt === undefined,
      },
    },
    { message: ONE_EXPIRY },
  )
  expiresInDays?: number;
}

export class RevokeCreditGrantDto {
  @ApiProperty({
    required: false,
    maxLength: MAX_REASON_LENGTH,
    description: 'Why the credits are taken back; members of the workspace see it',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsSafeText({ max: MAX_REASON_LENGTH })
  reason?: string;
}

export class CreditGrantParamsDto extends IdQueryParamDto {
  @ApiProperty({ description: 'The id of the grant' })
  @IsUUID()
  grantId: string;
}

export class AdminWorkspaceCreditsDto {
  @ApiProperty({ type: () => CreditBalanceDto })
  balance: CreditBalanceDto;

  @ApiProperty({ type: () => CreditGrantDto, isArray: true })
  grants: CreditGrantDto[];
}

/** What a platform admin sees on top of the member's view. */
export class AdminCreditTransactionDto extends CreditTransactionDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null for the system',
  })
  createdBy: string | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
  })
  metadata: CreditMetadata | null;
}

export class AdminCreditTransactionPageDto {
  @ApiProperty({ type: () => AdminCreditTransactionDto, isArray: true })
  data: AdminCreditTransactionDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;
}

export class AdminCreditGrantResultDto {
  @ApiProperty({ format: 'uuid' })
  workspaceId: string;

  @ApiProperty({ type: () => CreditBalanceDto })
  balance: CreditBalanceDto;

  @ApiProperty({ type: () => CreditGrantDto })
  grant: CreditGrantDto;
}

export class AdminCreditRevokeResultDto extends AdminCreditGrantResultDto {
  @ApiProperty({ description: 'Unspent credits the revoke took away' })
  creditsRevoked: number;
}
