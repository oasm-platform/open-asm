/**
 * The HTTP shapes of workspace credits. A workspace member never sees who made
 * a transaction, its idempotency key or its metadata; see
 * `AdminCreditTransactionDto` for what platform admins also get.
 */
import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDate,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  isISO8601,
} from 'class-validator';
import {
  CREDIT_GRANT_CATEGORIES,
  CREDIT_TRANSACTION_STATUSES,
  CREDIT_TRANSACTION_TYPES,
  type CreditAllocation,
  type CreditGrantCategory,
  type CreditRejectReason,
  type CreditTransactionStatus,
  type CreditTransactionType,
} from '../workspace-credits.port';

const CREDIT_REJECT_REASONS: CreditRejectReason[] = [
  'not-metered',
  'expired-before-posting',
  'balance-limit',
  'invalid-source',
  'exceeds-debit',
];

export const DEFAULT_CREDIT_PAGE_SIZE = 50;
export const MAX_CREDIT_PAGE_SIZE = 100;

const HAS_TIME = /\d[Tt ]\d/;
const HAS_ZONE = /([Zz]|[+-]\d{2}(:?\d{2})?)$/;

/**
 * An ISO 8601 string becomes a Date; anything else stays and fails @IsDate. A
 * time without a zone is UTC, like in the database, not the server's own zone.
 */
export const toIsoDate = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string' || !isISO8601(value, { strict: true })) return value;
  return new Date(HAS_TIME.test(value) && !HAS_ZONE.test(value) ? `${value}Z` : value);
};

/**
 * Only `metered` is set while the workspace is not metered; the other fields
 * are all there when it is.
 */
export class CreditBalanceDto {
  @ApiProperty({ description: 'Whether credits of the workspace are metered' })
  metered: boolean;

  @ApiProperty({
    required: false,
    example: 1000,
    description: 'Credits the workspace can spend now',
  })
  available?: number;

  @ApiProperty({
    required: false,
    example: 50000,
    description:
      'Monthly credits the next period starts with; a scheduled plan change shows here from the period before it takes effect',
  })
  monthlyAllowance?: number;

  @ApiProperty({
    type: String,
    format: 'date-time',
    required: false,
    description: "Start of the plan's monthly periods",
  })
  periodAnchor?: Date;

  @ApiProperty({ type: String, format: 'date-time', required: false })
  periodStart?: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    required: false,
    description: 'When the next monthly grant is due',
  })
  periodEnd?: Date;
}

export class CreditGrantDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: CREDIT_GRANT_CATEGORIES })
  category: CreditGrantCategory;

  @ApiProperty({ example: 1000, description: 'Credits granted' })
  amount: number;

  @ApiProperty({ example: 400, description: 'Credits not spent yet' })
  remaining: number;

  @ApiProperty({ type: String, format: 'date-time' })
  startsAt: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'Not usable from this moment on',
  })
  expiresAt: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  revokedAt: Date | null;

  @ApiProperty({
    format: 'uuid',
    description: 'The transaction that created the grant',
  })
  transactionId: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;
}

export class CreditTransactionDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: CREDIT_TRANSACTION_TYPES })
  type: CreditTransactionType;

  @ApiProperty({ enum: CREDIT_TRANSACTION_STATUSES })
  status: CreditTransactionStatus;

  @ApiProperty({
    example: -3500,
    description: 'Positive when credits are added, negative when taken',
  })
  amount: number;

  @ApiProperty({ type: Number, nullable: true, description: 'Null until posted' })
  balanceAfter: number | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The debit a refund gives back',
  })
  sourceTransactionId: string | null;

  @ApiProperty({ enum: CREDIT_GRANT_CATEGORIES, nullable: true })
  grantCategory: CreditGrantCategory | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  grantStartsAt: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  grantExpiresAt: Date | null;

  @ApiProperty({ type: String, nullable: true })
  reason: string | null;

  @ApiProperty({ enum: CREDIT_REJECT_REASONS, nullable: true })
  rejectReason: CreditRejectReason | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  postedAt: Date | null;
}

export class CreditAllocationDto implements CreditAllocation {
  @ApiProperty({ format: 'uuid' })
  grantId: string;

  @ApiProperty({
    description: 'Positive when added to the grant, negative when taken',
  })
  amount: number;
}

export class CreditTransactionDetailDto extends CreditTransactionDto {
  @ApiProperty({ type: () => CreditAllocationDto, isArray: true })
  allocations: CreditAllocationDto[];
}

export class CreditTransactionPageDto {
  @ApiProperty({ type: () => CreditTransactionDto, isArray: true })
  data: CreditTransactionDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Pass as `cursor` for the next page; null on the last one',
  })
  nextCursor: string | null;
}

export class ListCreditGrantsQueryDto {
  @ApiProperty({ enum: CREDIT_GRANT_CATEGORIES, required: false })
  @IsOptional()
  @IsIn(CREDIT_GRANT_CATEGORIES)
  category?: CreditGrantCategory;

  @ApiProperty({
    type: Boolean,
    required: false,
    description: 'Also spent, expired and revoked grants',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (value === 'true') return true;
    return value === 'false' ? false : value;
  })
  @IsBoolean()
  includeClosed?: boolean;
}

export class ListCreditTransactionsQueryDto {
  @ApiProperty({ enum: CREDIT_TRANSACTION_TYPES, required: false })
  @IsOptional()
  @IsIn(CREDIT_TRANSACTION_TYPES)
  type?: CreditTransactionType;

  @ApiProperty({ enum: CREDIT_TRANSACTION_STATUSES, required: false })
  @IsOptional()
  @IsIn(CREDIT_TRANSACTION_STATUSES)
  status?: CreditTransactionStatus;

  @ApiProperty({ type: String, format: 'date-time', required: false })
  @IsOptional()
  @Transform(toIsoDate)
  @IsDate()
  from?: Date;

  @ApiProperty({ type: String, format: 'date-time', required: false })
  @IsOptional()
  @Transform(toIsoDate)
  @IsDate()
  to?: Date;

  @ApiProperty({
    required: false,
    description: '`nextCursor` of the previous page',
  })
  @IsOptional()
  @IsString()
  @IsSafeText({ max: 200 })
  cursor?: string;

  @ApiProperty({
    required: false,
    minimum: 1,
    maximum: MAX_CREDIT_PAGE_SIZE,
    default: DEFAULT_CREDIT_PAGE_SIZE,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(MAX_CREDIT_PAGE_SIZE)
  limit: number = DEFAULT_CREDIT_PAGE_SIZE;
}
