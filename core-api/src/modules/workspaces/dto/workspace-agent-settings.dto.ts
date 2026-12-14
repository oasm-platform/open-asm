import { ApiProperty, PartialType } from '@nestjs/swagger';
import { IsBoolean, ValidateIf } from 'class-validator';

export class WorkspaceAgentSettingsDto {
  @ApiProperty({
    default: false,
    description:
      'Decrypt HTTPS made by agent shell commands in the worker egress proxy so the HTTP request log shows requests and responses instead of CONNECT rows',
  })
  @IsBoolean()
  httpLogTlsIntercept: boolean;

  @ApiProperty({
    default: false,
    description:
      'Let agents run the exploration engine: a planner that dispatches intents to background workers, started from an Agent-mode conversation',
  })
  @IsBoolean()
  explorationEngine: boolean;
}

export class UpdateWorkspaceAgentSettingsDto extends PartialType(
  WorkspaceAgentSettingsDto,
) {
  // PartialType's IsOptional also lets null through, which would be stored.
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  declare httpLogTlsIntercept?: boolean;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  declare explorationEngine?: boolean;
}
