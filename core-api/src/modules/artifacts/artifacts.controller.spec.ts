import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { Reflector } from '@nestjs/core';
import { ArtifactsController } from './artifacts.controller';

describe('ArtifactsController API key allow-list', () => {
  const reflector = new Reflector();
  const proto = ArtifactsController.prototype as unknown as Record<string, () => unknown>;
  const openRoutes = ['getMany', 'getUsage', 'getById', 'download'];

  const allowsApiKey = (name: string): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [proto[name], ArtifactsController]) === true;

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
