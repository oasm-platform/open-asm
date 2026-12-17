import { Reflector } from '@nestjs/core';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { PlatformDocsController } from './platform-docs.controller';

describe('PlatformDocsController', () => {
  const proto = PlatformDocsController.prototype;
  const handlers = [proto.reference, proto.document];

  it('is public on every handler: AuthGuard reads it from the handler', () => {
    for (const handler of handlers) {
      expect(Reflect.getMetadata('PUBLIC', handler)).toBe(true);
    }
  });

  it('is never open to API keys through @ApiKeyAccess', () => {
    const reflector = new Reflector();
    for (const handler of handlers) {
      expect(
        reflector.getAllAndOverride(ApiKeyAccess, [handler, PlatformDocsController]),
      ).toBeUndefined();
    }
  });

  it('is excluded from the Swagger documents', () => {
    // DECORATORS.API_EXCLUDE_CONTROLLER of @nestjs/swagger, not exported
    expect(
      Reflect.getMetadata('swagger/apiExcludeController', PlatformDocsController),
    ).toBeTruthy();
  });
});
