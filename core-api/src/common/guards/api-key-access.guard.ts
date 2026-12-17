import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLE_METADATA_KEY } from '../constants/app.constants';
import {
  ApiKeyAccess,
  ApiKeyOnly,
} from '../decorators/api-key-access.decorator';
import { WorkspacePermissions } from '../decorators/workspace-permissions.decorator';
import type { Role } from '../enums/enum';
import type { RequestWithMetadata } from '../interfaces/app.interface';

/**
 * Allow-list for API key requests. Runs right after the global AuthGuard,
 * which sets `request.apiKey` for a key-authenticated request; browser
 * sessions and non-HTTP contexts pass through untouched.
 *
 * A key request is admitted only when the route:
 *  - is marked `@ApiKeyOnly()` (MCP, which checks permissions per tool), or
 *  - is marked `@ApiKeyAccess()` (handler overrides class), declares at least
 *    one permission key through `@WorkspaceAccess(...)` — an empty list only
 *    checks membership, which cannot be limited by a key's scopes — and has no
 *    `@Roles`/`@Admin`.
 * The permission keys themselves are still enforced by WorkspacePermissionGuard
 * against the key's effective permissions; this guard only decides whether the
 * route is open to keys at all, so a route added later is closed by default.
 */
@Injectable()
export class ApiKeyAccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;

    const request = context.switchToHttp().getRequest<RequestWithMetadata>();
    if (!request.apiKey) return true;

    const targets = [context.getHandler(), context.getClass()];

    if (this.reflector.getAllAndOverride(ApiKeyOnly, targets) === true) {
      return true;
    }

    const marked = this.reflector.getAllAndOverride(ApiKeyAccess, targets);
    const permissions = this.reflector.getAllAndOverride(
      WorkspacePermissions,
      targets,
    );
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(
      ROLE_METADATA_KEY,
      targets,
    );

    if (marked !== true || !permissions?.length || roles !== undefined) {
      throw new ForbiddenException('This endpoint is not available to API keys');
    }
    return true;
  }
}
