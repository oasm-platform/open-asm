import type { ExecutionContext } from '@nestjs/common';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLE_METADATA_KEY } from '../constants/app.constants';
import { ApiKeyAccess, ApiKeyOnly } from '../decorators/api-key-access.decorator';
import { WorkspacePermissions } from '../decorators/workspace-permissions.decorator';
import { Role } from '../enums/enum';
import { ApiKeyAccessGuard } from './api-key-access.guard';

describe('ApiKeyAccessGuard', () => {
  let guard: ApiKeyAccessGuard;
  let request: { apiKey?: { apiKeyId: string } };
  let contextType: string;
  let handlerFn: () => void;
  let classRef: new () => unknown;

  const makeContext = () =>
    ({
      getType: () => contextType,
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => handlerFn,
      getClass: () => classRef,
    }) as unknown as ExecutionContext;

  const asKey = () => {
    request.apiKey = { apiKeyId: 'k1' };
  };

  beforeEach(() => {
    request = {};
    contextType = 'http';
    handlerFn = function handler(): void {};
    classRef = class Controller {};
    guard = new ApiKeyAccessGuard(new Reflector());
  });

  describe('requests that are not API key requests', () => {
    it('lets a session request through on an unmarked route', () => {
      expect(guard.canActivate(makeContext())).toBe(true);
    });

    it('lets non-http contexts through even if a key is attached', () => {
      asKey();
      contextType = 'rpc';
      expect(guard.canActivate(makeContext())).toBe(true);
    });
  });

  describe('API key requests', () => {
    it('allows a marked handler with a non-empty @WorkspaceAccess', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, handlerFn);
      Reflect.defineMetadata(WorkspacePermissions.KEY, ['asset.read'], handlerFn);
      expect(guard.canActivate(makeContext())).toBe(true);
    });

    it('rejects an unmarked route', () => {
      asKey();
      Reflect.defineMetadata(WorkspacePermissions.KEY, ['asset.read'], handlerFn);
      expect(() => guard.canActivate(makeContext())).toThrow(
        new ForbiddenException('This endpoint is not available to API keys'),
      );
    });

    it('rejects a marked route without @WorkspaceAccess permissions', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, handlerFn);
      expect(() => guard.canActivate(makeContext())).toThrow(ForbiddenException);
    });

    it('rejects a marked route whose @WorkspaceAccess() list is empty', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, handlerFn);
      Reflect.defineMetadata(WorkspacePermissions.KEY, [], handlerFn);
      expect(() => guard.canActivate(makeContext())).toThrow(ForbiddenException);
    });

    it('rejects a marked route that also carries @Roles', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, handlerFn);
      Reflect.defineMetadata(WorkspacePermissions.KEY, ['asset.read'], handlerFn);
      Reflect.defineMetadata(ROLE_METADATA_KEY, [Role.ADMIN], handlerFn);
      expect(() => guard.canActivate(makeContext())).toThrow(ForbiddenException);
    });

    it('rejects when the class carries @Roles even if the handler is marked', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, handlerFn);
      Reflect.defineMetadata(WorkspacePermissions.KEY, ['asset.read'], handlerFn);
      Reflect.defineMetadata(ROLE_METADATA_KEY, [Role.ADMIN], classRef);
      expect(() => guard.canActivate(makeContext())).toThrow(ForbiddenException);
    });

    it('honours a class-level mark', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, classRef);
      Reflect.defineMetadata(WorkspacePermissions.KEY, ['asset.read'], classRef);
      expect(guard.canActivate(makeContext())).toBe(true);
    });

    it('lets @ApiKeyAccess(false) on a handler carve it out of a marked class', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyAccess.KEY, true, classRef);
      Reflect.defineMetadata(ApiKeyAccess.KEY, false, handlerFn);
      Reflect.defineMetadata(WorkspacePermissions.KEY, ['asset.read'], classRef);
      expect(() => guard.canActivate(makeContext())).toThrow(ForbiddenException);
    });

    it('passes an @ApiKeyOnly route without further checks (MCP checks per tool)', () => {
      asKey();
      Reflect.defineMetadata(ApiKeyOnly.KEY, true, handlerFn);
      expect(guard.canActivate(makeContext())).toBe(true);
    });
  });
});
