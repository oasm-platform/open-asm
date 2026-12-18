import { API_GLOBAL_PREFIX } from '@/common/constants/app.constants';
import { AgentsModule } from '@/modules/agents/agents.module';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { json } from 'body-parser';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';

/**
 * The JSON body parser runs before the guards, so this limit bounds requests
 * that are not authenticated yet (any caller can post to the MCP routes).
 * It is explicit because body-parser's 100kb default is only implicit.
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
    // MCP POST routes need a JSON body parser (global bodyParser: false)
    consumer
      .apply(json({ limit: MCP_BODY_LIMIT }))
      .forRoutes(
        `/${API_GLOBAL_PREFIX}/mcp`,
        `/${API_GLOBAL_PREFIX}/mcp/message`,
      );
  }
}
