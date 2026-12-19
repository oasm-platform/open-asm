import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsUUID,
} from 'class-validator';

/** Most keys one bulk call may act on. */
export const API_KEY_BULK_MAX_IDS = 100;

/**
 * The keys a bulk disable, enable or delete acts on. Each id once, so the
 * returned count can never exceed what the caller listed; the row menu of the
 * console sends a list of one.
 */
export class BulkApiKeyIdsDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: API_KEY_BULK_MAX_IDS,
    description: `IDs of the API keys; at least one, at most ${API_KEY_BULK_MAX_IDS}, no duplicates.`,
  })
  // UUIDs are case-insensitive: compare them in one case so a repeat cannot hide
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((id: unknown) => (typeof id === 'string' ? id.toLowerCase() : id))
      : value,
  )
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @ArrayMaxSize(API_KEY_BULK_MAX_IDS)
  @IsUUID('all', { each: true })
  ids!: string[];
}

/** How many keys a bulk call actually changed or deleted. */
export class BulkApiKeyResultDto {
  @ApiProperty({
    description:
      'Keys this call changed: a key already in the requested state is not counted.',
  })
  count!: number;
}
