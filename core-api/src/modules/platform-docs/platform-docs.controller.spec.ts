import { Reflector } from '@nestjs/core';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { NotFoundError } from '@/common/errors/domain.errors';
import { PlatformDocsController } from './platform-docs.controller';
import type { PlatformDocsService } from './platform-docs.service';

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

  describe('before the docs are set up', () => {
    const controller = new PlatformDocsController({
      getReferenceHtml: () => undefined,
      getDocument: () => undefined,
    } as unknown as PlatformDocsService);

    it('answers the domain NotFoundError (404) on both routes, with one message', () => {
      expect(() => controller.reference()).toThrow(NotFoundError);
      expect(() => controller.document()).toThrow(NotFoundError);
      expect(() => controller.reference()).toThrow(
        'Platform API docs are not available',
      );
      expect(() => controller.document()).toThrow(
        'Platform API docs are not available',
      );
    });
  });

  it('is excluded from the Swagger documents', () => {
    // DECORATORS.API_EXCLUDE_CONTROLLER of @nestjs/swagger, not exported
    expect(
      Reflect.getMetadata('swagger/apiExcludeController', PlatformDocsController),
    ).toBeTruthy();
  });
});
