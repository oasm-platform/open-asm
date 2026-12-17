import { API_KEY_NAME_MAX_LENGTH } from '@/common/constants/app.constants';
import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { ApiProperty, PickType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';
import type { ApiKeyStatus } from '../domain/api-key.aggregate';
import { API_KEY_STATUSES } from './api-key.dto';

/** Trims a search term; one that is empty afterwards is no filter at all. */
const trimmedOrAbsent = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  return text === '' ? undefined : text;
};

/**
 * Page window plus optional member, search and status filters. The list has
 * one stable order (newest first, then id) so the base sort parameters are not
 * offered: they would be accepted and ignored. `search` is declared here with
 * its own meaning (key name or public id), not inherited from the base.
 */
export class ListWorkspaceApiKeysQueryDto extends PickType(GetManyBaseQueryParams, [
  'page',
  'limit',
] as const) {
  @ApiProperty({
    required: false,
    description: 'Only the keys of this workspace member (a member id, not a user id).',
  })
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @ApiProperty({
    required: false,
    maxLength: API_KEY_NAME_MAX_LENGTH,
    description:
      'Case-insensitive text found in the key name or its public id. Leading and trailing spaces are ignored; an empty value means no filter.',
  })
  @Transform(trimmedOrAbsent)
  @IsOptional()
  @IsString()
  @IsSafeText({ max: API_KEY_NAME_MAX_LENGTH })
  search?: string;

  @ApiProperty({
    required: false,
    enum: API_KEY_STATUSES,
    enumName: 'ApiKeyStatus',
    description:
      'Only keys in this state at the time of the request: active (not disabled, not expired), disabled (switched off, not expired) or expired (past its expiry, whether or not disabled).',
  })
  @IsOptional()
  @IsIn(API_KEY_STATUSES)
  status?: ApiKeyStatus;
}
