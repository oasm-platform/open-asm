import type { ExecutionContext } from '@nestjs/common';
import { Controller, Get, Post } from '@nestjs/common';
import { DiscoveryModule, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  ApiKeyAccess,
  ApiKeyOnly,
} from '@/common/decorators/api-key-access.decorator';
import { Roles } from '@/common/decorators/app.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Role } from '@/common/enums/enum';
import { ApiKeyAccessGuard } from '@/common/guards/api-key-access.guard';
import { ApiKeyOperationsDiscovery } from './api-key-operations.discovery';

@Controller('marked')
class MarkedController {
  @Get()
  @ApiKeyAccess()
  @WorkspacePermissions(['asset.read'])
  list() {}

  @Post()
  @ApiKeyAccess()
  @WorkspacePermissions(['asset.write', 'asset.read'])
  create() {}

  @Get('unmarked')
  @WorkspacePermissions(['asset.read'])
  unmarked() {}

  @Get('no-permission')
  @ApiKeyAccess()
  noPermission() {}

  @Get('empty-permission')
  @ApiKeyAccess()
  @WorkspacePermissions([])
  emptyPermission() {}

  @Get('opted-out')
  @ApiKeyAccess(false)
  @WorkspacePermissions(['asset.read'])
  optedOut() {}

  @Get('role-gated')
  @ApiKeyAccess()
  @Roles(Role.ADMIN)
  @WorkspacePermissions(['asset.read'])
  roleGated() {}

  /** Not a route: a class-level mark must not list it. */
  helper() {}
}

@ApiKeyAccess()
@WorkspacePermissions(['target.read'])
@Controller('class-marked')
class ClassMarkedController {
  @Get()
  inherits() {}

  @Get('own-permission')
  @WorkspacePermissions(['target.write'])
  ownPermission() {}

  @Get('carved-out')
  @ApiKeyAccess(false)
  carvedOut() {}
}

@Roles(Role.ADMIN)
@Controller('admin-like')
class RoleGatedController {
  @Get()
  @ApiKeyAccess()
  @WorkspacePermissions(['asset.read'])
  list() {}
}

@ApiKeyOnly()
@Controller('only')
class ApiKeyOnlyController {
  @Get()
  stream() {}

  @Post('message')
  message() {}
}

@Controller('plain')
class PlainController {
  @Get()
  @WorkspacePermissions(['asset.read'])
  list() {}
}

class BaseController {
  @Get('inherited')
  @ApiKeyAccess()
  @WorkspacePermissions(['asset.read'])
  inheritedRoute() {}
}

@Controller('derived')
class DerivedController extends BaseController {}

const CONTROLLERS = [
  MarkedController,
  ClassMarkedController,
  RoleGatedController,
  ApiKeyOnlyController,
  PlainController,
  DerivedController,
];

/** Whether ApiKeyAccessGuard admits a key request to this handler. */
function guardAdmits(
  guard: ApiKeyAccessGuard,
  controller: new () => object,
  method: string,
): boolean {
  const context = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ apiKey: { apiKeyId: 'k' } }) }),
    getHandler: () => (controller.prototype as Record<string, () => void>)[method],
    getClass: () => controller,
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(context);
  } catch {
    return false;
  }
}

describe('ApiKeyOperationsDiscovery', () => {
  let discovery: ApiKeyOperationsDiscovery;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: CONTROLLERS,
      providers: [ApiKeyOperationsDiscovery],
    }).compile();
    discovery = moduleRef.get(ApiKeyOperationsDiscovery);
  });

  const ids = () =>
    discovery
      .discover()
      .map((operation) => operation.operationId)
      .sort();

  it('lists the marked handlers, named like Nest Swagger names operations', () => {
    expect(ids()).toEqual(
      expect.arrayContaining([
        'MarkedController_create',
        'MarkedController_list',
      ]),
    );
  });

  it('skips unmarked, permission-less, role-gated and opted-out handlers', () => {
    const found = ids();

    for (const id of [
      'MarkedController_unmarked',
      'MarkedController_noPermission',
      'MarkedController_emptyPermission',
      'MarkedController_optedOut',
      'MarkedController_roleGated',
      'PlainController_list',
      'RoleGatedController_list',
    ]) {
      expect(found).not.toContain(id);
    }
  });

  it('skips a method that is not a route', () => {
    expect(ids()).not.toContain('MarkedController_helper');
  });

  it('applies a class-level mark, with the handler overriding the class', () => {
    const operations = discovery.discover();
    const permissionsOf = (id: string) =>
      operations.find((operation) => operation.operationId === id)?.permissions;

    expect(permissionsOf('ClassMarkedController_inherits')).toEqual(['target.read']);
    expect(permissionsOf('ClassMarkedController_ownPermission')).toEqual([
      'target.write',
    ]);
    expect(ids()).not.toContain('ClassMarkedController_carvedOut');
  });

  it('lists every route of an ApiKeyOnly controller with no route-level permissions', () => {
    const operations = discovery
      .discover()
      .filter((operation) => operation.operationId.startsWith('ApiKeyOnlyController_'));

    expect(operations.map((o) => [o.operationId, o.permissions]).sort()).toEqual([
      ['ApiKeyOnlyController_message', []],
      ['ApiKeyOnlyController_stream', []],
    ]);
  });

  it('keeps the declared permission keys in order', () => {
    expect(
      discovery
        .discover()
        .find((operation) => operation.operationId === 'MarkedController_create')
        ?.permissions,
    ).toEqual(['asset.write', 'asset.read']);
  });

  it('names an inherited route after the concrete controller', () => {
    expect(ids()).toContain('DerivedController_inheritedRoute');
  });

  it('returns exactly the routes ApiKeyAccessGuard lets a key through', () => {
    const guard = new ApiKeyAccessGuard(new Reflector());
    const allowed: string[] = [];

    for (const controller of CONTROLLERS) {
      const names = new Set<string>();
      for (
        let proto = controller.prototype as object;
        proto && proto !== Object.prototype;
        proto = Object.getPrototypeOf(proto) as object
      ) {
        Object.getOwnPropertyNames(proto)
          .filter((name) => name !== 'constructor')
          .forEach((name) => names.add(name));
      }
      for (const name of names) {
        const handler = (controller.prototype as unknown as Record<string, unknown>)[name];
        const isRoute = Reflect.getMetadata('path', handler as object) !== undefined;
        if (isRoute && guardAdmits(guard, controller, name)) {
          allowed.push(`${controller.name}_${name}`);
        }
      }
    }

    expect(ids()).toEqual(allowed.sort());
  });
});
