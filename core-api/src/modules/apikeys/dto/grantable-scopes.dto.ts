import { ApiProperty } from '@nestjs/swagger';

export class ApiKeyPresetScopesDto {
  @ApiProperty({ type: [String], description: 'Scopes the read preset would grant you now.' })
  read: string[];

  @ApiProperty({ type: [String], description: 'Scopes the write preset would grant you now.' })
  write: string[];
}

export class GrantableScopesDto {
  @ApiProperty({
    type: [String],
    description:
      'Permission keys you may put on a key: the catalog limited to what you hold, without the keys an API key may never carry.',
  })
  scopes: string[];

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'One description for every key in scopes, in the language of the request (lang query, then x-custom-lang header, then Accept-Language), English when there is no translation.',
  })
  descriptions: Record<string, string>;

  @ApiProperty({ type: () => ApiKeyPresetScopesDto })
  presets: ApiKeyPresetScopesDto;
}
