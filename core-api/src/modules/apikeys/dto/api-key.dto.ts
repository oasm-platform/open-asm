import { ApiProperty } from '@nestjs/swagger';
import type { ApiKeyStatus } from '../domain/api-key.aggregate';
import type { ApiKeyPermissionType, ApiKeyPreset } from '../domain/api-key-scopes';

export const API_KEY_NAME_MAX_LENGTH = 100;
export const API_KEY_PRESETS: ApiKeyPreset[] = ['read', 'write'];
export const API_KEY_PERMISSION_TYPES: ApiKeyPermissionType[] = ['all', 'read', 'custom'];
export const API_KEY_STATUSES: ApiKeyStatus[] = ['active', 'disabled', 'expired'];

/** A key owner as responses expose them: id, name and image only. */
export class ApiKeyOwnerDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ required: false, nullable: true, type: String })
  image?: string | null;
}

/** An API key as listed and shown. Neither the token nor its hash is ever part of it. */
export class ApiKeyDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({
    description:
      'Public part of the token, oasm_<publicId>_<secret>; safe to show to identify the key.',
  })
  publicId: string;

  @ApiProperty({
    description:
      'Last 3 characters of the secret, to recognise a key in a list; the secret itself is never returned again',
  })
  lastChars: string;

  @ApiProperty({
    type: [String],
    description: 'Permission keys granted when the key was issued.',
  })
  scopes: string[];

  @ApiProperty({
    type: [String],
    description:
      'What the key can use right now: its scopes limited to what its owner holds at this moment.',
  })
  effectiveScopes: string[];

  @ApiProperty({
    enum: API_KEY_PERMISSION_TYPES,
    enumName: 'ApiKeyPermissionType',
    description:
      'Inferred from scopes (the preset is not stored): read = only .read scopes; all = has a .write scope and covers what the write preset gives the owner now; custom = anything else.',
  })
  permissionType: ApiKeyPermissionType;

  @ApiProperty({
    description: 'True when effectiveScopes is narrower than scopes (the owner lost permissions).',
  })
  isDegraded: boolean;

  @ApiProperty({
    enum: API_KEY_STATUSES,
    enumName: 'ApiKeyStatus',
    description:
      'expired (past its expiry, wins over everything), disabled (switched off, can be enabled again) or active.',
  })
  status: ApiKeyStatus;

  @ApiProperty({ type: Date, nullable: true, description: 'Null: never expires.' })
  expiresAt: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  lastUsedAt: Date | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When the key was disabled; null while it is enabled.',
  })
  disabledAt: Date | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty({ type: () => ApiKeyOwnerDto })
  owner: ApiKeyOwnerDto;
}
