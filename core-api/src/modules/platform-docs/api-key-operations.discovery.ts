import { Injectable } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, Reflector } from '@nestjs/core';
import { ROLE_METADATA_KEY } from '@/common/constants/app.constants';
import {
  ApiKeyAccess,
  ApiKeyOnly,
} from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import type { Role } from '@/common/enums/enum';
import type { ApiKeyOperation } from './api-key-operation.interface';

type Handler = (...args: unknown[]) => unknown;
type ControllerClass = abstract new (...args: never[]) => object;

/**
 * Lists the routes an API key may call, read from the same metadata
 * `ApiKeyAccessGuard` reads and resolved by the same rules (handler overrides
 * class), so the platform docs never list a route the guard refuses.
 */
@Injectable()
export class ApiKeyOperationsDiscovery {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly reflector: Reflector,
  ) {}

  discover(): ApiKeyOperation[] {
    const operations = new Map<string, ApiKeyOperation>();

    for (const { metatype: candidate } of this.discovery.getControllers()) {
      if (typeof candidate !== 'function') continue;
      const metatype = candidate as ControllerClass;

      for (const handler of this.routesOf(metatype)) {
        const permissions = this.openTo(metatype, handler);
        if (permissions) {
          // Nest Swagger builds the id from the function's own name
          const operationId = `${metatype.name}_${handler.name}`;
          operations.set(operationId, { operationId, permissions });
        }
      }
    }

    return [...operations.values()];
  }

  /** Permission keys when a key may call the route, else undefined. */
  private openTo(
    controller: ControllerClass,
    handler: Handler,
  ): string[] | undefined {
    const targets = [handler, controller];
    const permissions =
      this.reflector.getAllAndOverride(WorkspacePermissions, targets) ?? [];

    if (this.reflector.getAllAndOverride(ApiKeyOnly, targets) === true) {
      return [...permissions];
    }

    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(
      ROLE_METADATA_KEY,
      targets,
    );
    const open =
      this.reflector.getAllAndOverride(ApiKeyAccess, targets) === true &&
      permissions.length > 0 &&
      roles === undefined;
    return open ? [...permissions] : undefined;
  }

  /** The route handlers of a controller class, inherited ones included. */
  private routesOf(controller: ControllerClass): Handler[] {
    const routes = new Map<string, Handler>();

    for (
      let proto: object | null = controller.prototype as object;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor' || routes.has(name)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(proto, name);
        const handler: unknown = descriptor?.value;
        if (typeof handler !== 'function') continue;
        const isRoute =
          Reflect.hasMetadata(PATH_METADATA, handler) &&
          Reflect.hasMetadata(METHOD_METADATA, handler);
        if (isRoute) routes.set(name, handler as Handler);
      }
    }

    return [...routes.values()];
  }
}
