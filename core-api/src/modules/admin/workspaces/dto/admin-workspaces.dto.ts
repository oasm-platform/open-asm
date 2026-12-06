import { GetManyBaseQueryParams } from '@/common/dtos/get-many-base.dto';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

/** Owner of a workspace, as seen by a platform admin. */
export class AdminWorkspaceUserDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  email: string;

  @ApiProperty({ type: String, required: false, nullable: true })
  image?: string | null;
}

export class AdminWorkspaceDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: String, required: false, nullable: true })
  description?: string | null;

  @ApiProperty({
    type: () => AdminWorkspaceUserDto,
    nullable: true,
    description: 'Null only if the owner row is missing',
  })
  owner: AdminWorkspaceUserDto | null;

  @ApiProperty()
  isAssetsDiscovery: boolean;

  @ApiProperty()
  isAutoEnableAssetAfterDiscovered: boolean;

  @ApiProperty({ example: 10 })
  targetCount: number;

  @ApiProperty({ example: 5 })
  memberCount: number;

  @ApiProperty({
    type: String,
    format: 'date-time',
    required: false,
    nullable: true,
  })
  archivedAt?: Date | null;

  @ApiProperty({ type: Boolean, required: false, nullable: true })
  banned?: boolean | null;

  @ApiProperty({ type: String, required: false, nullable: true })
  banReason?: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    required: false,
    nullable: true,
  })
  banExpires?: Date | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

// Skip validation only when the field is absent. `@IsOptional` would also let
// `null` through, which the NOT NULL columns below reject with a 500.
const unlessAbsent = (field: string) =>
  ValidateIf((dto: Record<string, unknown>) => dto[field] !== undefined);

/** Fields a platform admin may change. Omitted fields are left as they are. */
export class UpdateAdminWorkspaceDto {
  @ApiProperty({ required: false })
  @unlessAbsent('name')
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiProperty({ type: String, required: false, nullable: true })
  @IsOptional()
  @IsString()
  description?: string | null;

  @ApiProperty({ required: false })
  @unlessAbsent('isAssetsDiscovery')
  @IsBoolean()
  isAssetsDiscovery?: boolean;

  @ApiProperty({ required: false })
  @unlessAbsent('isAutoEnableAssetAfterDiscovered')
  @IsBoolean()
  isAutoEnableAssetAfterDiscovered?: boolean;
}

/** Ten years: far beyond any real ban, and a valid Date for banExpires. */
const MAX_BAN_SECONDS = 315_360_000;

/**
 * Ban or unban a workspace. Same shape as better-auth's ban-user for a user
 * (`banReason`, `banExpiresIn` in seconds), except that a ban needs a reason.
 */
export class BanWorkspaceDto {
  @ApiProperty({
    example: true,
    description: 'Whether to ban (true) or unban (false) the workspace',
  })
  @IsBoolean()
  isBanned: boolean;

  @ApiProperty({
    required: false,
    maxLength: 500,
    description: 'Why the workspace is banned. Required when banning',
  })
  @ValidateIf((dto: BanWorkspaceDto) => dto.isBanned === true)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  banReason?: string;

  @ApiProperty({
    required: false,
    maximum: MAX_BAN_SECONDS,
    description: 'Seconds until the ban expires. Omit for a permanent ban',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_BAN_SECONDS)
  banExpiresIn?: number;
}

/** `search` matches the workspace name or the owner's name/email. */
export class GetManyAdminWorkspacesDto extends GetManyBaseQueryParams {
  @ApiProperty({
    required: false,
    description: 'true = archived only, false = active only, omit = both',
  })
  @IsBoolean()
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  isArchived?: boolean;

  @ApiProperty({
    required: false,
    description: 'true = banned only, false = not banned only, omit = both',
  })
  @IsBoolean()
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  isBanned?: boolean;
}
