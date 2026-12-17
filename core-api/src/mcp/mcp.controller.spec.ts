import { ApiKeyOnly } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import type { ApiKeyPrincipal } from '@/common/interfaces/api-key-principal.interface';
import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { McpController } from './mcp.controller';
import type { McpService } from './mcp.service';

const principal: ApiKeyPrincipal = {
  apiKeyId: 'key-1',
  publicId: 'pub1',
  name: 'ci',
  workspaceId: 'workspace-1',
  memberId: 'member-1',
  userId: 'user-1',
  scopes: ['asset.read'],
};

describe('McpController', () => {
  const reflector = new Reflector();
  let mcpService: {
    handleSSEConnection: jest.Mock;
    handleMessage: jest.Mock;
    handleStreamableRequest: jest.Mock;
  };
  let controller: McpController;

  beforeEach(() => {
    mcpService = {
      handleSSEConnection: jest.fn().mockResolvedValue(undefined),
      handleMessage: jest.fn().mockResolvedValue(undefined),
      handleStreamableRequest: jest.fn().mockResolvedValue(undefined),
    };
    controller = new McpController(mcpService as unknown as McpService);
  });

  describe('access metadata', () => {
    it('is reachable by API keys only', () => {
      expect(reflector.get(ApiKeyOnly, McpController)).toBe(true);
    });

    it('binds the workspace with an empty @WorkspaceAccess() and no per-route keys', () => {
      expect(reflector.get(WorkspacePermissions, McpController)).toEqual([]);
      expect(
        Reflect.getMetadata(GUARDS_METADATA, McpController) as unknown[],
      ).toContain(WorkspacePermissionGuard);
    });
  });

  describe('handleSSE', () => {
    it('opens the session in the bound workspace for the calling key', async () => {
      const req = { workspaceId: 'workspace-1', apiKey: principal, headers: {} };
      const res = {} as NodeResponse;

      await controller.handleSSE(req as unknown as RequestWithMetadata, res);

      expect(mcpService.handleSSEConnection).toHaveBeenCalledWith(
        'workspace-1',
        principal,
        req,
        res,
      );
    });

    it('refuses a request with no API key principal', async () => {
      const req = { workspaceId: 'workspace-1', headers: {} };

      await expect(
        controller.handleSSE(
          req as unknown as RequestWithMetadata,
          {} as NodeResponse,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mcpService.handleSSEConnection).not.toHaveBeenCalled();
    });
  });

  describe('handleSSE with an Mcp-Session-Id header', () => {
    it('serves the Streamable HTTP server stream instead of opening a legacy SSE session', async () => {
      const req = {
        workspaceId: 'workspace-1',
        apiKey: principal,
        headers: { 'mcp-session-id': 's1' },
      };
      const res = {} as NodeResponse;

      await controller.handleSSE(req as unknown as RequestWithMetadata, res);

      expect(mcpService.handleStreamableRequest).toHaveBeenCalledWith(
        req,
        res,
        principal,
        'workspace-1',
      );
      expect(mcpService.handleSSEConnection).not.toHaveBeenCalled();
    });
  });

  describe('handleStreamable', () => {
    it('passes the calling key and the bound workspace to the Streamable HTTP handler', async () => {
      const req = { workspaceId: 'workspace-1', apiKey: principal };
      const res = {} as NodeResponse;

      await controller.handleStreamable(req as unknown as RequestWithMetadata, res);

      expect(mcpService.handleStreamableRequest).toHaveBeenCalledWith(
        req,
        res,
        principal,
        'workspace-1',
      );
    });

    it('refuses a request with no API key principal', async () => {
      await expect(
        controller.handleStreamable({} as unknown as RequestWithMetadata, {} as NodeResponse),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mcpService.handleStreamableRequest).not.toHaveBeenCalled();
    });
  });

  describe('handleMessage', () => {
    it('passes the calling key and the bound workspace so the session can be matched to them', async () => {
      const req = {
        apiKey: principal,
        workspaceId: 'workspace-1',
        query: { sessionId: 's1' },
      };
      const res = {} as NodeResponse;

      await controller.handleMessage(
        req as unknown as RequestWithMetadata & NodeRequest,
        res,
      );

      expect(mcpService.handleMessage).toHaveBeenCalledWith(
        req,
        res,
        principal,
        'workspace-1',
      );
    });

    it('refuses a request with no API key principal', async () => {
      await expect(
        controller.handleMessage(
          { query: {} } as unknown as RequestWithMetadata & NodeRequest,
          {} as NodeResponse,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mcpService.handleMessage).not.toHaveBeenCalled();
    });
  });
});
