import { API_GLOBAL_PREFIX } from '@/common/constants/app.constants';
import { AgentsModule } from '@/modules/agents/agents.module';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { json } from 'body-parser';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';

/**
 * The message route is reached before any key check (the session id is what
 * ties a message to a key), so its body is bounded explicitly: body-parser's
 * 100kb default is only implicit.
 */
export const MCP_BODY_LIMIT = '256kb';

@Module({
  imports: [AgentsModule],
  controllers: [McpController],
  providers: [McpService],
  exports: [McpService],
})
export class McpServerModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // MCP message endpoint needs JSON body parser (global bodyParser: false)
    consumer
      .apply(json({ limit: MCP_BODY_LIMIT }))
      .forRoutes(`/${API_GLOBAL_PREFIX}/mcp/message`);
  }
}
