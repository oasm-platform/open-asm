import { json } from 'body-parser';
import { MCP_BODY_LIMIT, McpServerModule } from './mcp.module';

jest.mock('body-parser', () => ({ json: jest.fn(() => 'json-middleware') }));
// The module wiring is under test, not the services behind it (their imports pull in ESM-only auth code)
jest.mock('@/modules/agents/agents.module', () => ({ AgentsModule: class AgentsModule {} }));
jest.mock('./mcp.controller', () => ({ McpController: class McpController {} }));
jest.mock('./mcp.service', () => ({ McpService: class McpService {} }));

describe('McpServerModule', () => {
  it('parses the body of both the Streamable HTTP and the legacy message route with an explicit small limit: the route is reached before any key check', () => {
    const forRoutes = jest.fn();
    const consumer = { apply: jest.fn().mockReturnValue({ forRoutes }) };

    new McpServerModule().configure(consumer);

    expect(MCP_BODY_LIMIT).toBe('256kb');
    expect(json).toHaveBeenCalledWith({ limit: '256kb' });
    expect(consumer.apply).toHaveBeenCalledWith('json-middleware');
    expect(forRoutes).toHaveBeenCalledWith('/api/mcp', '/api/mcp/message');
  });
});
