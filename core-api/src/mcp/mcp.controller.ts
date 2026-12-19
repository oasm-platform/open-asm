import {
  Controller,
  Delete,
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

  /**
   * Streamable HTTP clients open their server stream with GET plus an
   * `Mcp-Session-Id` header; a GET without one is a legacy SSE client.
   */
  @Get()
  async handleSSE(@Req() req: RequestWithMetadata, @Res() res: NodeResponse): Promise<void> {
    if (req.headers['mcp-session-id']) {
      await this.handleStreamable(req, res);
      return;
    }
    await this.mcpService.handleSSEConnection(
      req.workspaceId,
      this.principalOf(req),
      req,
      res,
    );
  }

  /** The Streamable HTTP endpoint: initialize and every client message arrive as POST. */
  @Post()
  async handleStreamable(
    @Req() req: RequestWithMetadata,
    @Res() res: NodeResponse,
  ): Promise<void> {
    await this.mcpService.handleStreamableRequest(
      req,
      res,
      this.principalOf(req),
      req.workspaceId,
    );
  }

  /**
   * Ends a Streamable HTTP session. Its own handler: stacking `@Post()` and
   * `@Delete()` on one method registers only the last-applied verb.
   */
  @Delete()
  async handleStreamableDelete(
    @Req() req: RequestWithMetadata,
    @Res() res: NodeResponse,
  ): Promise<void> {
    await this.handleStreamable(req, res);
  }

  /** Legacy SSE transport: the message route announced on the SSE stream. */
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
