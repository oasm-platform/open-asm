import { InvalidInputError } from '../../common/errors/domain.errors';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { UpdateApiKeyDto } from './dto/update-api-key.dto';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import {
  RejectUnknownBodyFields,
  RejectUnknownBodyFieldsInterceptor,
  declaredProperties,
} from './strict-body.interceptor';

class Handlers {
  @RejectUnknownBodyFields(CreateApiKeyDto)
  strict(): void {}

  @RejectUnknownBodyFields(UpdateApiKeyDto)
  strictUpdate(): void {}

  lenient(): void {}
}

describe('RejectUnknownBodyFieldsInterceptor', () => {
  const interceptor = new RejectUnknownBodyFieldsInterceptor(new Reflector());
  const handlers = new Handlers();

  const run = (handler: () => void, body: unknown) => {
    const next = { handle: jest.fn().mockReturnValue(of('done')) };
    const context = {
      getHandler: () => handler,
      getClass: () => Handlers,
      switchToHttp: () => ({ getRequest: () => ({ body }) }),
    };
    return { next, result: () => interceptor.intercept(context as never, next) };
  };

  it('lets a body with declared fields only through', () => {
    const { next, result } = run(handlers.strict, {
      name: 'CI',
      preset: 'read',
      expiresAt: '2027-01-01T00:00:00Z',
    });

    expect(() => result()).not.toThrow();
    expect(next.handle).toHaveBeenCalledTimes(1);
  });

  it('refuses a misspelt expiresAt, which the global whitelist would silently drop', () => {
    const { next, result } = run(handlers.strict, {
      name: 'CI',
      preset: 'read',
      expires_at: '2027-01-01T00:00:00Z',
    });

    expect(() => result()).toThrow(new InvalidInputError('Unknown field: expires_at'));
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('names every unknown field, capped, without echoing long values', () => {
    const body = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`extra${i}${'x'.repeat(100)}`, 'v']),
    );
    const { result } = run(handlers.strict, { name: 'CI', preset: 'read', ...body });

    let message = '';
    try {
      result();
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toMatch(/^Unknown fields: /);
    expect(message.length).toBeLessThan(800);
  });

  it('refuses __proto__ as an own field', () => {
    const { result } = run(handlers.strict, JSON.parse('{"name":"CI","preset":"read","__proto__":{"a":1}}'));

    expect(() => result()).toThrow(InvalidInputError);
  });

  it('lets an update body with declared fields only through, and refuses an undeclared one', () => {
    const ok = run(handlers.strictUpdate, { name: 'n', scopes: ['asset.read'] });
    const preset = run(handlers.strictUpdate, { preset: 'read' });
    const bad = run(handlers.strictUpdate, { name: 'n', expiresAt: '2027-01-01T00:00:00Z' });
    const status = run(handlers.strictUpdate, { disabledAt: null });

    expect(() => ok.result()).not.toThrow();
    expect(() => preset.result()).not.toThrow();
    expect(() => bad.result()).toThrow(new InvalidInputError('Unknown field: expiresAt'));
    expect(() => status.result()).toThrow(new InvalidInputError('Unknown field: disabledAt'));
    expect(bad.next.handle).not.toHaveBeenCalled();
  });

  it('leaves a body that is not an object to the validation pipe', () => {
    const { next, result } = run(handlers.strict, 'text');

    expect(() => result()).not.toThrow();
    expect(next.handle).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a handler without the marker', () => {
    const { next, result } = run(handlers.lenient, { anything: 1 });

    expect(() => result()).not.toThrow();
    expect(next.handle).toHaveBeenCalledTimes(1);
  });
});

describe('declaredProperties', () => {
  it('lists the validated properties of a DTO, nothing inherited from elsewhere', () => {
    expect([...declaredProperties(CreateApiKeyDto)].sort()).toEqual([
      'expiresAt',
      'name',
      'preset',
      'scopes',
    ]);
    expect([...declaredProperties(UpdateApiKeyDto)].sort()).toEqual([
      'name',
      'preset',
      'scopes',
    ]);
  });
});
