import { ApiProperty, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/**
 * An HTTP token that would neither retarget the request (Host), break its
 * framing (Content-Length, Transfer-Encoding), act hop-by-hop nor address a
 * proxy. The worker egress proxy applies the same rules (egress.CleanHeaders).
 */
const HEADER_NAME =
  /^(?!(?:host|content-length|transfer-encoding|connection|keep-alive|te|trailer|upgrade|expect|proxy-[!#$%&'*+.^_`|~0-9a-z-]*)$)[!#$%&'*+.^_`|~0-9a-z-]+$/i;
/** No control characters but tab: a line break would inject headers. */
// eslint-disable-next-line no-control-regex -- finding control characters is the point
const HEADER_VALUE = /^[^\x00-\x08\x0a-\x1f\x7f]*$/;

export const MAX_EGRESS_HEADERS = 20;

export class EgressHeaderDto {
  @ApiProperty({ example: 'X-Bug-Bounty' })
  @IsString()
  @MaxLength(128)
  @Matches(HEADER_NAME, {
    message:
      'name must be an HTTP header name other than Host, Content-Length, Transfer-Encoding, hop-by-hop or Proxy-* headers',
  })
  name: string;

  @ApiProperty({ example: 'alice' })
  @IsString()
  @MaxLength(1024)
  @Matches(HEADER_VALUE, { message: 'value must not contain line breaks or control characters' })
  value: string;
}

export class WorkspaceAgentSettingsDto {
  @ApiProperty({
    default: false,
    description:
      'Decrypt HTTPS made by agent shell commands in the worker egress proxy so the HTTP request log shows requests and responses instead of CONNECT rows',
  })
  @IsBoolean()
  httpLogTlsIntercept: boolean;

  @ApiProperty({
    type: [EgressHeaderDto],
    default: [],
    description:
      'Headers the worker egress proxy sets on requests made by agent shell commands, replacing a value the command sent itself. Applied to plain HTTP, and to HTTPS only when httpLogTlsIntercept is on. Stored unencrypted.',
  })
  @IsArray()
  @ArrayMaxSize(MAX_EGRESS_HEADERS)
  // Two values for one name would make the outgoing value depend on order.
  @ArrayUnique((h: EgressHeaderDto) =>
    typeof h?.name === 'string' ? h.name.toLowerCase() : h,
  )
  @ValidateNested({ each: true })
  @Type(() => EgressHeaderDto)
  egressHeaders: EgressHeaderDto[];
}

export class UpdateWorkspaceAgentSettingsDto extends PartialType(
  WorkspaceAgentSettingsDto,
) {
  // PartialType's IsOptional also lets null through, which would be stored.
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  declare httpLogTlsIntercept?: boolean;

  // ValidateIf only: redeclaring any custom validator here would drop the
  // base class's (class-validator keeps one set per property and kind).
  @ValidateIf((_, value) => value !== undefined)
  declare egressHeaders?: EgressHeaderDto[];
}
