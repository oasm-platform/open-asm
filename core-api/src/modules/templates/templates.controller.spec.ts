import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Reflector } from '@nestjs/core';
import { TemplatesController } from './templates.controller';

describe('TemplatesController workspace permission guards', () => {
  const reflector = new Reflector();

  const cases: Array<[string, string, string[]]> = [
    ['getMany', 'GET /', ['artifact.read']],
    ['getContent', 'GET /:id/content', ['artifact.read']],
    ['create', 'POST /', ['artifact.write']],
    ['saveContent', 'PUT /:id/content', ['artifact.write']],
    ['rename', 'PATCH /:id', ['artifact.write']],
    ['run', 'POST /run', ['artifact.read', 'vulnerability.write']],
  ];

  it.each(cases)('%s (%s) requires %j', (method, route, keys) => {
    const handler = (
      TemplatesController.prototype as unknown as Record<string, unknown>
    )[method] as object;
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handler,
      TemplatesController,
    ]);
    expect(required).toEqual(keys);
  });
});

describe('TemplatesController API key allow-list', () => {
  const reflector = new Reflector();
  const proto = TemplatesController.prototype as unknown as Record<string, () => unknown>;
  const openRoutes = ['getMany', 'getContent'];

  const allowsApiKey = (name: string): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [proto[name], TemplatesController]) === true;

  it.each(openRoutes)('%s is open to API keys', (name) => {
    expect(allowsApiKey(name)).toBe(true);
  });

  it('only the listed routes are open to API keys', () => {
    const open = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof proto[name] === 'function')
      .filter(allowsApiKey)
      .sort();

    expect(open).toEqual([...openRoutes].sort());
  });
});
