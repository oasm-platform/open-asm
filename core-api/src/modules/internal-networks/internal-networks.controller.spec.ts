import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Reflector } from '@nestjs/core';
import { InternalNetworksController } from './internal-networks.controller';

describe('InternalNetworksController workspace permission guards', () => {
  const reflector = new Reflector();

  const cases: Array<[string, string, string[]]> = [
    ['getManyInternalNetworks', 'GET /', ['network.read']],
    ['createInternalNetwork', 'POST /', ['network.write']],
    [
      'createTargetsFromInterfaces',
      'POST /targets',
      ['target.write'],
    ],
    [
      'getManyNetworkInterfaces',
      'GET /:id/network-interfaces',
      ['network.read'],
    ],
    ['getInternalNetworkById', 'GET /:id', ['network.read']],
    ['updateInternalNetworkById', 'PATCH /:id', ['network.write']],
    ['deleteInternalNetwork', 'DELETE /:id', ['network.write']],
  ];

  it.each(cases)('%s (%s) requires %j', (method, route, keys) => {
    const handler = (
      InternalNetworksController.prototype as Record<string, unknown>
    )[method] as object;
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handler,
      InternalNetworksController,
    ]);
    expect(required).toEqual(keys);
  });
});

describe('InternalNetworksController API key allow-list', () => {
  const reflector = new Reflector();
  const proto = InternalNetworksController.prototype as unknown as Record<string, () => unknown>;
  const openRoutes = ['getManyInternalNetworks', 'getInternalNetworkById', 'getManyNetworkInterfaces'];

  const allowsApiKey = (name: string): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [proto[name], InternalNetworksController]) === true;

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
