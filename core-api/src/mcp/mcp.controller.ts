import {
  Controller,
  Get,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { ApiKeyOnly } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import type { ApiKeyPrincipal } from '@/common/interfaces/api-key-principal.interface';
import { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { McpService } from './mcp.service';

/**
 * The OASM MCP server, for API keys only. AuthGuard authenticates the key,
 * `@WorkspaceAccess()` binds the workspace the key belongs to, and the key's
 * permissions are applied per tool call (see McpService), not per route.
 */
@ApiTags('MCP')
@ApiKeyOnly()
@WorkspaceAccess()
@Controller('mcp')
export class McpController {
  constructor(private readonly mcpService: McpService) {}

  @Get()
  async handleSSE(@Req() req: RequestWithMetadata, @Res() res: NodeResponse): Promise<void> {
    await this.mcpService.handleSSEConnection(
      req.workspaceId,
      this.principalOf(req),
      req,
      res,
    );
  }

  @Post('message')
  async handleMessage(
    @Req() req: RequestWithMetadata & NodeRequest,
    @Res() res: NodeResponse,
  ): Promise<void> {
    await this.mcpService.handleMessage(
      req,
      res,
      this.principalOf(req),
      req.workspaceId,
    );
  }

  /** ApiKeyOnly guarantees AuthGuard set it; a missing one is refused, never assumed. */
  private principalOf(req: RequestWithMetadata): ApiKeyPrincipal {
    if (!req.apiKey) throw new UnauthorizedException('API key required');
    return req.apiKey;
  }
}
