import { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { WorkspacePermissions } from '../decorators/workspace-permissions.decorator';
import {
  getWorkspaceIdFromRequest,
  getWorkspaceIdHeader,
} from '../decorators/workspace-id.decorator';
import { INVALID_API_KEY_MESSAGE } from '../constants/app.constants';
import { RequestWithMetadata } from '../interfaces/app.interface';
import {
  effectivePermissions,
  firstMissingPermission,
} from '../utils/permission-keys.util';
import { isUUID } from 'class-validator';
import { isNotFound } from '@/common/errors/error-checks';
import type { ApiKeyPrincipal } from '../interfaces/api-key-principal.interface';

// Same check `WorkspaceId` uses, applied here so a malformed header is a 400
// instead of a Postgres UUID-cast 500 from the membership lookup.
function isUUIDFormat(value: string): boolean {
  return isUUID(value);
}

/**
 * Metadata key for the per-route override declaring which route param holds the
 * target workspace id. Set via `@WorkspaceAccess(..., { workspaceParam })`.
 */
export const WORKSPACE_ROUTE_PARAM = 'workspaceRouteParam';

/**
 * Guards a handler against members lacking the required workspace permission
 * keys. Required keys are declared with `@WorkspacePermissions(...)`.
 *
 * Resolves the workspace id in this order:
 *  1. an explicit `:workspaceId` route param;
 *  2. the route param named by `WORKSPACE_ROUTE_PARAM` metadata
 *     (`@WorkspaceAccess(..., { workspaceParam: 'id' })`) when configured —
 *     used on `/workspaces/:id` routes where `:id` IS the target workspace;
 *  3. the `X-Workspace-ID` header / `wid` cookie;
 *  4. the generic `:id` route param (feature routes use entity ids in `:id`,
 *     so the header/cookie wins for them unless step 2 is set).
 * A member whose permission groups grant `'*'` passes every check.
 *
 * An API key request (`request.apiKey`) is bound to the key's workspace: that
 * is the default, and a `:workspaceId` param, the `workspaceParam` param or an
 * X-Workspace-Id header naming any other workspace is a 403. The wid cookie
 * and a bare `:id` param are not consulted. The membership found must be the
 * one that issued the key, and the permissions checked (and published on
 * `request.permissions`) are the key's scopes limited to what the owner holds
 * right now.
 */
@Injectable()
export class WorkspacePermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly workspacesService: WorkspacesService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithMetadata>();

    const userId = request.user?.id;
    if (!userId) {
      throw new ForbiddenException('User not authenticated');
    }

    const workspaceParam = this.reflector.getAllAndOverride<string | undefined>(
      WORKSPACE_ROUTE_PARAM,
      [context.getHandler(), context.getClass()],
    );

    const apiKey = request.apiKey;
    const workspaceId = apiKey
      ? this.resolveApiKeyWorkspaceId(request, apiKey, workspaceParam)
      : (this.workspaceIdFromRoute(request, workspaceParam) ??
        getWorkspaceIdFromRequest(request) ??
        (request.params?.id as string | undefined));
    if (!workspaceId) {
      throw new ForbiddenException('Workspace ID not provided in headers');
    }
    // The workspace id reaches the membership lookup right after this. If it
    // is not a UUID, Postgres fails the comparison with a 500 deep inside the
    // query. Validate it here and surface the same 400 the `@WorkspaceId()`
    // parameter decorator already produces for the UUID route params.
    if (!isUUIDFormat(workspaceId)) {
      throw new BadRequestException('Workspace id null or invalid');
    }

    // Publish the resolved id so downstream interceptors (audit log) can
    // attribute the request to the workspace without re-resolving it.
    request.workspaceId = workspaceId;

    let permissionKeys: string[];
    try {
      const resolved = await this.workspacesService.getMembershipWithPermissions(
        workspaceId,
        userId,
      );
      permissionKeys = resolved.permissionKeys;
      request.membership = resolved.membership;
    } catch (error) {
      // Non-members get 403, never revealing whether the workspace exists
      if (isNotFound(error)) {
        throw new ForbiddenException(
          'You do not have permission to perform this action',
        );
      }
      throw error;
    }

    if (apiKey) {
      // The member row must be the one that issued the key: a member removed
      // and invited back is a new row, and the old key must not revive.
      if (request.membership?.id !== apiKey.memberId) {
        throw new UnauthorizedException(INVALID_API_KEY_MESSAGE);
      }
      // Recomputed on every request from the owner's current keys, never
      // cached: a demoted owner weakens the key on the very next call.
      permissionKeys = effectivePermissions(permissionKeys, apiKey.scopes);
    }

    request.permissions = permissionKeys;

    const required = this.reflector.getAllAndOverride(
      WorkspacePermissions,
      [context.getHandler(), context.getClass()],
    );

    if (required && required.length > 0) {
      if (firstMissingPermission(permissionKeys, required) !== null) {
        throw new ForbiddenException(
          'You do not have permission to perform this action',
        );
      }
    }

    return true;
  }

  /** The workspace id a route names: its `:workspaceId` param, else the param `workspaceParam` points at. */
  private workspaceIdFromRoute(
    request: RequestWithMetadata,
    workspaceParam: string | undefined,
  ): string | undefined {
    return (
      (request.params?.workspaceId as string | undefined) ??
      (workspaceParam
        ? (request.params?.[workspaceParam] as string | undefined)
        : undefined)
    );
  }

  /**
   * The workspace an API key request acts on: its own, unless the request
   * names another one, which is refused with the same 403 a non-member gets.
   */
  private resolveApiKeyWorkspaceId(
    request: RequestWithMetadata,
    apiKey: ApiKeyPrincipal,
    workspaceParam: string | undefined,
  ): string {
    const named =
      this.workspaceIdFromRoute(request, workspaceParam) ??
      getWorkspaceIdHeader(request);
    if (named !== undefined && named !== apiKey.workspaceId) {
      throw new ForbiddenException(
        'You do not have permission to perform this action',
      );
    }
    return apiKey.workspaceId;
  }
}
