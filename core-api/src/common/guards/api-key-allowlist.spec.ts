import { readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { API_KEY_FORBIDDEN_SCOPES } from '../constants/app.constants';

/**
 * Pins the set of routes an API key may call. Marking a route with
 * @ApiKeyAccess() (or unmarking one) fails this spec until the snapshot is
 * updated on purpose:
 *   UPDATE_API_KEY_ALLOWLIST=1 pnpm exec jest src/common/guards/api-key-allowlist.spec.ts
 * then review the diff of api-key-allowlist.expected.json like a security
 * change. Source-scanned (not loaded) because importing every controller pulls
 * in the whole app; the scan reads the TypeScript AST, so a decorator is seen
 * wherever it sits in the handler's decorator list (above or below
 * @ApiKeyAccess, on one line or many) and every route belongs to the class
 * that declares it, even with several controllers in one file.
 */
const SRC_ROOT = join(__dirname, '..', '..');
const EXPECTED_FILE = join(__dirname, 'api-key-allowlist.expected.json');
const CATALOG_FILE = join(
  SRC_ROOT,
  'modules',
  'workspaces',
  'permission-catalog.json',
);

function controllerFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return controllerFiles(full);
    return entry.endsWith('.controller.ts') ? [full] : [];
  });
}

interface Decorator {
  name: string;
  args: readonly ts.Expression[];
}

interface ScannedRoute {
  /** `ClassName.handler` */
  id: string;
  /** Carries @ApiKeyAccess() that is not `@ApiKeyAccess(false)`. */
  marked: boolean;
  /** @Roles/@Admin on the handler or its class. */
  roleGated: boolean;
  /** String literals of @WorkspaceAccess: the handler's own, else its class's. */
  workspaceKeys: string[];
}

interface ScannedController {
  className: string;
  /** @ApiKeyAccess() on the class itself. */
  classMarked: boolean;
  /** @Roles/@Admin on the class itself. */
  classRoleGated: boolean;
  routes: ScannedRoute[];
}

function decoratorsOf(node: ts.Node): Decorator[] {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : [];
  return (decorators ?? []).flatMap((decorator) => {
    const { expression } = decorator;
    if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression)) {
      return [{ name: expression.expression.text, args: [...expression.arguments] }];
    }
    if (ts.isIdentifier(expression)) return [{ name: expression.text, args: [] }];
    return [];
  });
}

/** `@ApiKeyAccess()` opens the route; `@ApiKeyAccess(false)` is the carve-out and does not. */
function opensToKeys(decorators: Decorator[]): boolean {
  return decorators.some(
    (decorator) =>
      decorator.name === 'ApiKeyAccess' &&
      decorator.args[0]?.kind !== ts.SyntaxKind.FalseKeyword,
  );
}

function isRoleGate(decorators: Decorator[]): boolean {
  return decorators.some((d) => d.name === 'Roles' || d.name === 'Admin');
}

function workspaceKeysOf(decorators: Decorator[]): string[] | undefined {
  const access = decorators.filter((d) => d.name === 'WorkspaceAccess');
  if (access.length === 0) return undefined;
  return access.flatMap((d) =>
    d.args.filter(ts.isStringLiteralLike).map((arg) => arg.text),
  );
}

function scanController(fileName: string, source: string): ScannedController[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const controllers: ScannedController[] = [];
  for (const statement of file.statements) {
    if (!ts.isClassDeclaration(statement) || !statement.name) continue;
    const className = statement.name.text;
    const classDecorators = decoratorsOf(statement);
    const routes: ScannedRoute[] = [];
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
      const handlerDecorators = decoratorsOf(member);
      routes.push({
        id: `${className}.${member.name.text}`,
        marked: opensToKeys(handlerDecorators),
        roleGated: isRoleGate(handlerDecorators) || isRoleGate(classDecorators),
        workspaceKeys:
          workspaceKeysOf(handlerDecorators) ??
          workspaceKeysOf(classDecorators) ??
          [],
      });
    }
    controllers.push({
      className,
      classMarked: opensToKeys(classDecorators),
      classRoleGated: isRoleGate(classDecorators),
      routes,
    });
  }
  return controllers;
}

function scanApp(): ScannedController[] {
  return controllerFiles(SRC_ROOT).flatMap((file) =>
    scanController(file, readFileSync(file, 'utf8')),
  );
}

function catalogKeys(): string[] {
  const catalog = JSON.parse(readFileSync(CATALOG_FILE, 'utf8')) as {
    resource: string;
    actions: { action: string }[];
  }[];
  return catalog.flatMap(({ resource, actions }) =>
    actions.map(({ action }) => `${resource}.${action}`),
  );
}

describe('API key allow-list scanner', () => {
  const scan = (source: string) => scanController('fixture.controller.ts', source);

  it('sees a mark placed above or below the other decorators', () => {
    const [controller] = scan(`
      export class A {
        @ApiKeyAccess()
        @WorkspaceAccess('asset.read')
        above() {}

        @WorkspaceAccess('asset.read')
        @ApiKeyAccess()
        below() {}
      }
    `);

    expect(controller.routes.map((r) => [r.id, r.marked])).toEqual([
      ['A.above', true],
      ['A.below', true],
    ]);
  });

  it('does not treat @ApiKeyAccess(false) as a mark', () => {
    const [controller] = scan(`
      export class A {
        @ApiKeyAccess(false)
        @WorkspaceAccess('asset.read')
        carvedOut() {}
      }
    `);

    expect(controller.routes[0].marked).toBe(false);
  });

  it('sees @Roles and @Admin on either side of the mark, on one line or many', () => {
    const [controller] = scan(`
      export class A {
        @Roles(Role.ADMIN)
        @ApiKeyAccess()
        @WorkspaceAccess('asset.read')
        rolesAbove() {}

        @ApiKeyAccess()
        @WorkspaceAccess('asset.read')
        @Admin()
        adminBelow() {}

        @ApiKeyAccess()
        @ApiResponse({
          status: 200,
        })
        @Roles(
          Role.ADMIN,
        )
        @WorkspaceAccess(
          'asset.read',
        )
        multiLine() {}

        @ApiKeyAccess()
        @WorkspaceAccess('asset.read')
        clean() {}
      }
    `);

    expect(controller.routes.map((r) => [r.id, r.roleGated])).toEqual([
      ['A.rolesAbove', true],
      ['A.adminBelow', true],
      ['A.multiLine', true],
      ['A.clean', false],
    ]);
    expect(controller.routes[2].workspaceKeys).toEqual(['asset.read']);
  });

  it('reads the string literals of a multi-line @WorkspaceAccess and skips the options object', () => {
    const [controller] = scan(`
      export class A {
        @ApiKeyAccess()
        @WorkspaceAccess(
          'workspace.read',
          'asset.read',
          { workspaceParam: 'id' },
        )
        handler() {}
      }
    `);

    expect(controller.routes[0].workspaceKeys).toEqual([
      'workspace.read',
      'asset.read',
    ]);
  });

  it('falls back to the class-level @WorkspaceAccess and @Roles', () => {
    const [controller] = scan(`
      @Roles(Role.ADMIN)
      @WorkspaceAccess('asset.read')
      export class A {
        @ApiKeyAccess()
        inherits() {}

        @ApiKeyAccess()
        @WorkspaceAccess('target.read')
        overrides() {}
      }
    `);

    expect(controller.classRoleGated).toBe(true);
    expect(controller.routes.map((r) => [r.workspaceKeys, r.roleGated])).toEqual([
      [['asset.read'], true],
      [['target.read'], true],
    ]);
  });

  it('flags a class-level mark', () => {
    const [controller] = scan(`
      @ApiKeyAccess()
      export class A {
        handler() {}
      }
    `);

    expect(controller.classMarked).toBe(true);
  });

  it('attributes each route to the class that declares it when a file has two controllers', () => {
    const controllers = scan(`
      export class IssuesController {
        @ApiKeyAccess()
        @WorkspaceAccess('issue.read')
        getMany() {}
      }

      @Roles(Role.ADMIN)
      export class IssueRulesController {
        @WorkspaceAccess('issue.read')
        getMany() {}
      }
    `);

    expect(
      controllers.map((c) => [c.className, c.routes.map((r) => [r.id, r.marked, r.roleGated])]),
    ).toEqual([
      ['IssuesController', [['IssuesController.getMany', true, false]]],
      ['IssueRulesController', [['IssueRulesController.getMany', false, true]]],
    ]);
  });
});

describe('API key allow-list', () => {
  const controllers = scanApp();
  const routes = controllers
    .flatMap((controller) => controller.routes)
    .filter((route) => route.marked)
    .sort((a, b) => a.id.localeCompare(b.id));
  const permissionKeys = catalogKeys();

  it('finds the controllers', () => {
    expect(controllers.length).toBeGreaterThan(20);
    expect(routes.length).toBeGreaterThan(0);
  });

  it('is never applied to a whole controller', () => {
    expect(
      controllers.filter((c) => c.classMarked).map((c) => c.className),
    ).toEqual([]);
  });

  it('never puts a role gate on a whole controller that has an open route', () => {
    expect(
      controllers
        .filter((c) => c.classRoleGated && c.routes.some((r) => r.marked))
        .map((c) => c.className),
    ).toEqual([]);
  });

  it('has no role gate on any open route', () => {
    expect(routes.filter((route) => route.roleGated).map((r) => r.id)).toEqual(
      [],
    );
  });

  it('keeps a @WorkspaceAccess with a key of the permission catalog on every open route', () => {
    expect(permissionKeys).toContain('asset.read');
    expect(
      routes
        .filter(
          (route) =>
            !route.workspaceKeys.some((key) => permissionKeys.includes(key)),
        )
        .map((r) => r.id),
    ).toEqual([]);
  });

  it('never requires a scope an API key cannot hold', () => {
    expect(
      routes
        .filter((route) =>
          route.workspaceKeys.some((key) =>
            API_KEY_FORBIDDEN_SCOPES.includes(key),
          ),
        )
        .map((r) => r.id),
    ).toEqual([]);
  });

  it('matches the reviewed snapshot', () => {
    const actual = routes.map((r) => r.id);
    if (process.env.UPDATE_API_KEY_ALLOWLIST === '1') {
      writeFileSync(EXPECTED_FILE, JSON.stringify(actual, null, 2) + '\n');
    }
    const expected = JSON.parse(
      readFileSync(EXPECTED_FILE, 'utf8'),
    ) as string[];
    expect(actual).toEqual(expected);
  });
});
