import {
  API_KEY_MAX_TTL_DAYS,
  API_KEY_NAME_MAX_LENGTH,
} from '@/common/constants/app.constants';
import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import { isIsoDateTime } from '@/common/utils/filter-tree';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  ValidateBy,
  ValidateIf,
  type ValidationArguments,
} from 'class-validator';
import { API_KEY_PRESETS } from './api-key.dto';
import type { ApiKeyPreset } from '../domain/api-key-scopes';

/** Trims a string before it is validated, so a name of only whitespace is empty. */
export const trimmed = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Date, time and a zone: without a zone the instant would depend on a guess. */
const ZONED_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const IsZonedIsoDateTime = (): PropertyDecorator =>
  ValidateBy({
    name: 'isZonedIsoDateTime',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && ZONED_DATE_TIME.test(value) && isIsoDateTime(value),
      defaultMessage: (args?: ValidationArguments) =>
        `${args?.property} must be an ISO 8601 date-time with a zone, such as 2027-01-31T10:00:00Z or 2027-01-31T17:00:00+07:00`,
    },
  });

/** Fails when `other` is also given: the two are alternatives. */
export const NotWith = (other: string): PropertyDecorator =>
  ValidateBy({
    name: 'notWith',
    constraints: [other],
    validator: {
      validate: (value: unknown, args?: ValidationArguments) =>
        value === undefined ||
        (args?.object as Record<string, unknown>)[other] === undefined,
      defaultMessage: (args?: ValidationArguments) =>
        `Provide either ${other} or ${args?.property}, not both`,
    },
  });

/** A permission key such as `asset.read`; the catalog check happens when the key is issued. */
export const SCOPE_PATTERN = /^[a-z]+\.[a-z]+$/;
export const API_KEY_MAX_REQUEST_SCOPES = 100;

export class CreateApiKeyDto {
  @ApiProperty({ maxLength: API_KEY_NAME_MAX_LENGTH, example: 'CI scanner' })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @IsSafeText({ max: API_KEY_NAME_MAX_LENGTH })
  name: string;

  @ApiProperty({
    required: false,
    enum: API_KEY_PRESETS,
    description:
      'Shortcut for a scope set, expanded against your permissions now: read = every .read you hold, write = everything you hold except workspace.write. Give either preset or scopes.',
  })
  @ValidateIf(
    (dto: CreateApiKeyDto) => dto.preset !== undefined || dto.scopes === undefined,
  )
  @IsIn(API_KEY_PRESETS)
  preset?: ApiKeyPreset;

  @ApiProperty({
    required: false,
    type: [String],
    maxItems: API_KEY_MAX_REQUEST_SCOPES,
    example: ['asset.read', 'target.read'],
    description:
      'Permission keys to grant; each must be one you hold and one a key may carry. Give either preset or scopes.',
  })
  @ValidateIf((dto: CreateApiKeyDto) => dto.scopes !== undefined)
  @NotWith('preset')
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @ArrayMaxSize(API_KEY_MAX_REQUEST_SCOPES)
  @IsString({ each: true })
  @Matches(SCOPE_PATTERN, {
    each: true,
    message: 'each scope must look like resource.action',
  })
  scopes?: string[];

  @ApiProperty({
    required: false,
    type: String,
    format: 'date-time',
    description:
      `When the key stops working, within ${API_KEY_MAX_TTL_DAYS} days, as an ISO 8601 date-time with a zone (2027-01-31T10:00:00Z). Omit for a key that never expires.`,
  })
  @IsOptional()
  @IsZonedIsoDateTime()
  expiresAt?: string;
}
