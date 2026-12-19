import { ApiProperty } from '@nestjs/swagger';
import { ApiKeyDto } from './api-key.dto';

export class CreateApiKeyResponseDto {
  @ApiProperty({ type: () => ApiKeyDto })
  apiKey: ApiKeyDto;

  @ApiProperty({
    description:
      'The full token, oasm_<publicId>_<secret>. Shown only in this response; it cannot be read again.',
  })
  token: string;
}
