import { API_KEY_NAME_MAX_LENGTH } from '@/common/constants/app.constants';
import { IsSafeText } from '@/common/decorators/safe-text.decorator';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsString,
  Matches,
  ValidateBy,
  ValidateIf,
  type ValidationArguments,
} from 'class-validator';
import type { ApiKeyPreset } from '../domain/api-key-scopes';
import { API_KEY_PRESETS } from './api-key.dto';
import {
  API_KEY_MAX_REQUEST_SCOPES,
  NotWith,
  SCOPE_PATTERN,
  trimmed,
} from './create-api-key.dto';

const isGiven = (value: unknown): boolean => value !== undefined;

/** A request that changes nothing is a mistake, not a no-op. */
const nothingToUpdate = (dto: UpdateApiKeyDto): boolean =>
  !isGiven(dto.name) && !isGiven(dto.preset) && !isGiven(dto.scopes);

/**
 * The preset when given, and the "at least one field" rule of the whole body:
 * it is checked here, on the property that runs when everything is absent, so
 * an empty body gets one message instead of one per field.
 */
const IsPresetOrSomethingToUpdate = (): PropertyDecorator =>
  ValidateBy({
    name: 'isPresetOrSomethingToUpdate',
    validator: {
      validate: (value: unknown, args?: ValidationArguments) =>
        value === undefined
          ? !nothingToUpdate(args?.object as UpdateApiKeyDto)
          : API_KEY_PRESETS.includes(value as ApiKeyPreset),
      defaultMessage: (args?: ValidationArguments) =>
        args?.value === undefined
          ? 'Provide at least one of name, preset or scopes'
          : `preset must be one of the following values: ${API_KEY_PRESETS.join(', ')}`,
    },
  });

/**
 * Edits one of your own keys. At least one field; `preset` and `scopes` are
 * alternatives, like on create. The server re-checks scopes against what you
 * hold now.
 */
export class UpdateApiKeyDto {
  @ApiProperty({ required: false, maxLength: API_KEY_NAME_MAX_LENGTH })
  @ValidateIf((dto: UpdateApiKeyDto) => isGiven(dto.name))
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @IsSafeText({ max: API_KEY_NAME_MAX_LENGTH })
  name?: string;

  @ApiProperty({
    required: false,
    enum: API_KEY_PRESETS,
    description:
      'Replaces the scopes by a shortcut set, expanded against your permissions now: read = every .read you hold, write = everything you hold except workspace.write. Give either preset or scopes.',
  })
  @ValidateIf(
    (dto: UpdateApiKeyDto) => isGiven(dto.preset) || nothingToUpdate(dto),
  )
  @IsPresetOrSomethingToUpdate()
  preset?: ApiKeyPreset;

  @ApiProperty({
    required: false,
    type: [String],
    maxItems: API_KEY_MAX_REQUEST_SCOPES,
    example: ['asset.read', 'target.read'],
    description:
      'Replaces the scopes; each must be one you hold now and one a key may carry. Give either preset or scopes.',
  })
  @ValidateIf((dto: UpdateApiKeyDto) => isGiven(dto.scopes))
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
}
