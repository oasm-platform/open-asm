import { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import type { WorkspaceMembers } from '@/modules/workspaces/entities/workspace-members.entity';
import {
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { effectivePermissions } from '../utils/permission-keys.util';
import {
  WORKSPACE_ROUTE_PARAM,
  WorkspacePermissionGuard,
} from './workspace-permission.guard';

// effectivePermissions is implemented separately; the guard only has to feed it
// the owner's current keys and the key's scopes and honour what it returns.
jest.mock('../utils/permission-keys.util', () => ({
  ...jest.requireActual<object>('../utils/permission-keys.util'),
  effectivePermissions: jest.fn(),
}));

describe('WorkspacePermissionGuard', () => {
  let guard: WorkspacePermissionGuard;
  let mockWorkspacesService: {
    getMembershipWithPermissions: jest.Mock;
  };
  let mockReflector: { getAllAndOverride: jest.Mock };
  let mockRequest: {
    user: { id: string };
    params: Record<string, string>;
    headers: Record<string, string>;
    cookies?: Record<string, string>;
    membership?: unknown;
    permissions?: unknown;
    workspaceId?: string;
    apiKey?: unknown;
  };

  const workspaceId = randomUUID();
  const userId = randomUUID();

  const makeContext = () =>
    ({
      switchToHttp: () => ({ getRequest: () => mockRequest }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;

  beforeEach(async () => {
    mockRequest = {
      user: { id: userId },
      params: {},
      headers: {},
    };
    mockWorkspacesService = {
      getMembershipWithPermissions: jest.fn().mockResolvedValue({
        membership: { id: randomUUID() } as WorkspaceMembers,
        permissionKeys: ['member.read'],
      }),
    };
    mockReflector = {
      getAllAndOverride: jest.fn().mockImplementation((key: string) =>
        key === WORKSPACE_ROUTE_PARAM ? undefined : ['member.read'],
      ),
    };

    const module = await Test.createTestingModule({
      providers: [
        WorkspacePermissionGuard,
        { provide: WorkspacesService, useValue: mockWorkspacesService },
        { provide: Reflector, useValue: mockReflector },
      ],
    }).compile();

    guard = module.get(WorkspacePermissionGuard);
  });

  it('should pass when the member holds the required key', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      workspaceId,
      userId,
    );
    expect(mockRequest.membership).toBeDefined();
    expect(mockRequest.permissions).toEqual(['member.read']);
  });

  it('publishes the resolved workspace id on request.workspaceId (audit interceptor input)', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockRequest.workspaceId).toBe(workspaceId);
  });

  it('publishes the workspaceParam route param as request.workspaceId', async () => {
    mockRequest.params = { id: workspaceId };
    mockReflector.getAllAndOverride.mockImplementation((key: string) =>
      key === WORKSPACE_ROUTE_PARAM ? 'id' : ['member.read'],
    );

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockRequest.workspaceId).toBe(workspaceId);
  });

  it('should pass when the member holds the wildcard "*"', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: randomUUID() } as WorkspaceMembers,
      permissionKeys: ['*'],
    });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
  });

  it('should pass when the member holds the write key for a required read key', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockReflector.getAllAndOverride.mockReturnValue(['target.read']);
    mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: randomUUID() } as WorkspaceMembers,
      permissionKeys: ['target.write'],
    });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
  });

  it('should pass when the member holds both the write and read keys for a read requirement', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockReflector.getAllAndOverride.mockReturnValue(['member.read']);
    mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: randomUUID() } as WorkspaceMembers,
      permissionKeys: ['member.write', 'member.read'],
    });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
  });

  it('should forbid when the write key belongs to a different domain than the required read key', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: randomUUID() } as WorkspaceMembers,
      permissionKeys: ['target.write'],
    });

    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should forbid when the requirement is not a read key and only the write key is held', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockReflector.getAllAndOverride.mockReturnValue(['target.delete']);
    mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: randomUUID() } as WorkspaceMembers,
      permissionKeys: ['target.write'],
    });

    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should forbid when the member lacks the required key', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: randomUUID() } as WorkspaceMembers,
      permissionKeys: ['target.read'],
    });

    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should forbid non-members without leaking workspace existence', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockWorkspacesService.getMembershipWithPermissions.mockRejectedValue(
      new NotFoundException('Workspace member not found'),
    );

    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should fall back to the route :id param when no header is present', async () => {
    mockRequest.params = { id: workspaceId };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      workspaceId,
      userId,
    );
  });

  it('should prefer the X-Workspace-Id header over the route :id param', async () => {
    mockRequest.params = { id: randomUUID() };
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      workspaceId,
      userId,
    );
  });

  it('should prefer an explicit :workspaceId route param over the header', async () => {
    mockRequest.params = { workspaceId };
    mockRequest.headers = { 'X-Workspace-Id': randomUUID() };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      workspaceId,
      userId,
    );
  });

  it('should prefer the route :id param over the header when workspaceParam is configured', async () => {
    const urlWorkspaceId = randomUUID();
    mockReflector.getAllAndOverride.mockImplementation((key: string) =>
      key === WORKSPACE_ROUTE_PARAM ? 'id' : ['member.read'],
    );
    mockRequest.params = { id: urlWorkspaceId };
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      urlWorkspaceId,
      userId,
    );
  });

  it('should prefer an explicit :workspaceId route param over workspaceParam', async () => {
    mockReflector.getAllAndOverride.mockImplementation((key: string) =>
      key === WORKSPACE_ROUTE_PARAM ? 'id' : ['member.read'],
    );
    mockRequest.params = { workspaceId, id: randomUUID() };
    mockRequest.headers = { 'X-Workspace-Id': randomUUID() };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      workspaceId,
      userId,
    );
  });

  it('should pass the configured workspaceParam to membership check even without a header', async () => {
    mockReflector.getAllAndOverride.mockImplementation((key: string) =>
      key === WORKSPACE_ROUTE_PARAM ? 'id' : ['member.read'],
    );
    mockRequest.params = { id: workspaceId };

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    expect(mockWorkspacesService.getMembershipWithPermissions).toHaveBeenCalledWith(
      workspaceId,
      userId,
    );
  });

  it('should forbid when the workspace id is missing', async () => {
    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should forbid when the request carries no user', async () => {
    mockRequest.headers = { 'X-Workspace-Id': workspaceId };
    mockRequest.user = undefined as never;

    await expect(guard.canActivate(makeContext())).rejects.toThrow(
      ForbiddenException,
    );
  });

  describe('audit.read gating for the audit log endpoints (S4)', () => {
    const requireAuditRead = () => {
      mockReflector.getAllAndOverride.mockImplementation((key: string) =>
        key === WORKSPACE_ROUTE_PARAM ? 'id' : ['audit.read'],
      );
      mockRequest.params = { id: workspaceId };
    };

    it('allows a member holding audit.read (resolving the workspace from :id)', async () => {
      requireAuditRead();
      mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: randomUUID() } as WorkspaceMembers,
        permissionKeys: ['audit.read'],
      });

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(
        mockWorkspacesService.getMembershipWithPermissions,
      ).toHaveBeenCalledWith(workspaceId, userId);
    });

    it('allows the "*" wildcard holder (owner)', async () => {
      requireAuditRead();
      mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: randomUUID() } as WorkspaceMembers,
        permissionKeys: ['*'],
      });

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });

    it('forbids a member without audit.read', async () => {
      requireAuditRead();
      mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: randomUUID() } as WorkspaceMembers,
        permissionKeys: ['member.read'],
      });

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('API key requests', () => {
    const memberId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const scopes = ['asset.read', 'target.write'];
    const effective = jest.mocked(effectivePermissions);

    beforeEach(() => {
      mockRequest.apiKey = {
        apiKeyId: randomUUID(),
        publicId: 'abcdefghijkl',
        name: 'ci',
        workspaceId,
        memberId,
        userId,
        scopes,
      };
      mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: memberId } as WorkspaceMembers,
        permissionKeys: ['asset.write', 'target.write', 'member.read'],
      });
      mockReflector.getAllAndOverride.mockImplementation((key: string) =>
        key === WORKSPACE_ROUTE_PARAM ? undefined : ['asset.read'],
      );
      effective.mockReset();
      effective.mockReturnValue(['asset.read', 'target.write']);
    });

    it('defaults the workspace to the key workspace when the request names none', async () => {
      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(
        mockWorkspacesService.getMembershipWithPermissions,
      ).toHaveBeenCalledWith(workspaceId, userId);
      expect(mockRequest.workspaceId).toBe(workspaceId);
    });

    it('ignores the wid cookie', async () => {
      mockRequest.cookies = { wid: otherWorkspaceId };

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(
        mockWorkspacesService.getMembershipWithPermissions,
      ).toHaveBeenCalledWith(workspaceId, userId);
    });

    it('does not read a generic :id route param as a workspace', async () => {
      mockRequest.params = { id: randomUUID() };

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(
        mockWorkspacesService.getMembershipWithPermissions,
      ).toHaveBeenCalledWith(workspaceId, userId);
    });

    it('accepts an explicit header naming the key workspace', async () => {
      mockRequest.headers = { 'x-workspace-id': workspaceId };

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });

    it.each([
      ['header', () => (mockRequest.headers = { 'X-Workspace-Id': otherWorkspaceId })],
      ['lowercased header', () => (mockRequest.headers = { 'x-workspace-id': otherWorkspaceId })],
      ['malformed header', () => (mockRequest.headers = { 'x-workspace-id': 'not-a-uuid' })],
      ['workspaceId route param', () => (mockRequest.params = { workspaceId: otherWorkspaceId })],
      [
        'workspaceParam route param',
        () => {
          mockRequest.params = { id: otherWorkspaceId };
          mockReflector.getAllAndOverride.mockImplementation((key: string) =>
            key === WORKSPACE_ROUTE_PARAM ? 'id' : ['asset.read'],
          );
        },
      ],
    ])('forbids a different workspace named by the %s without a lookup', async (_name, arrange) => {
      arrange();

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        new ForbiddenException('You do not have permission to perform this action'),
      );
      expect(
        mockWorkspacesService.getMembershipWithPermissions,
      ).not.toHaveBeenCalled();
    });

    it('rejects with 401 when the membership is not the one that issued the key', async () => {
      mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: randomUUID() } as WorkspaceMembers,
        permissionKeys: ['asset.write'],
      });

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('sets request.permissions to the effective permissions, not the owner keys', async () => {
      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(effective).toHaveBeenCalledWith(
        ['asset.write', 'target.write', 'member.read'],
        scopes,
      );
      expect(mockRequest.permissions).toEqual(['asset.read', 'target.write']);
      expect(mockRequest.membership).toEqual({ id: memberId });
    });

    it('forbids a route whose key the effective set lacks, even though the owner holds it', async () => {
      mockReflector.getAllAndOverride.mockImplementation((key: string) =>
        key === WORKSPACE_ROUTE_PARAM ? undefined : ['member.read'],
      );

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('forbids x.write when the key was degraded to x.read', async () => {
      mockReflector.getAllAndOverride.mockImplementation((key: string) =>
        key === WORKSPACE_ROUTE_PARAM ? undefined : ['target.write'],
      );
      effective.mockReturnValue(['target.read']);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('passes x.read when the effective set holds x.write', async () => {
      mockReflector.getAllAndOverride.mockImplementation((key: string) =>
        key === WORKSPACE_ROUTE_PARAM ? undefined : ['target.read'],
      );

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
    });

    it('forbids a key whose effective set is empty', async () => {
      effective.mockReturnValue([]);

      await expect(guard.canActivate(makeContext())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('recomputes the effective permissions on every request', async () => {
      await guard.canActivate(makeContext());
      effective.mockReturnValue(['asset.read']);
      await guard.canActivate(makeContext());

      expect(effective).toHaveBeenCalledTimes(2);
      expect(mockRequest.permissions).toEqual(['asset.read']);
    });

    it('never calls effectivePermissions for session requests', async () => {
      delete mockRequest.apiKey;
      mockRequest.headers = { 'X-Workspace-Id': workspaceId };
      mockWorkspacesService.getMembershipWithPermissions.mockResolvedValue({
        membership: { id: randomUUID() } as WorkspaceMembers,
        permissionKeys: ['asset.read'],
      });

      await expect(guard.canActivate(makeContext())).resolves.toBe(true);
      expect(effective).not.toHaveBeenCalled();
      expect(mockRequest.permissions).toEqual(['asset.read']);
    });
  });
});
