import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { Reflector } from '@nestjs/core';
import { SearchController } from './search.controller';

describe('SearchController API key allow-list', () => {
  const reflector = new Reflector();

  const allowsApiKey = (method: () => unknown): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [method, SearchController]) === true;

  const handlerNames = (): string[] =>
    Object.getOwnPropertyNames(SearchController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof SearchController.prototype[name] === 'function');

  const open = ['searchAssetsTargets'];

  it.each(open)('%s is open to API keys', (method) => {
    expect(allowsApiKey(SearchController.prototype[method])).toBe(true);
  });

  it('opens no other route to API keys', () => {
    const opened = handlerNames()
      .filter((name) => allowsApiKey(SearchController.prototype[name]))
      .sort();

    expect(opened).toEqual([...open].sort());
  });
});
