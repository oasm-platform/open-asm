import { ApiKeyAccess, ApiKeyOnly } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import type { UserContextPayload } from '@/common/interfaces/app.interface';
import {
  HEADERS_METADATA,
  HTTP_CODE_METADATA,
  INTERCEPTORS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { Reflector } from '@nestjs/core';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import {
  PUBLISH_EVENT_KEY,
  type PublishEventConfig,
} from '../event-bridge/publishing/publish-event.decorator';
import { ApiKeysController } from './apikeys.controller';
import type { ApiKeyDto } from './dto/api-key.dto';
import type { CreateApiKeyResponseDto } from './dto/create-api-key-response.dto';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { BulkApiKeyIdsDto } from './dto/bulk-api-key-ids.dto';
import { UpdateApiKeyDto } from './dto/update-api-key.dto';
import {
  REJECT_UNKNOWN_BODY_FIELDS_KEY,
  RejectUnknownBodyFieldsInterceptor,
} from './strict-body.interceptor';

type Handler = (...args: never[]) => unknown;

describe('ApiKeysController', () => {
  const reflector = new Reflector();
  const proto = ApiKeysController.prototype as unknown as Record<string, Handler>;

  const routes: Record<
    string,
    { method: RequestMethod; path: string; permission: string }
  > = {
    grantableScopes: { method: RequestMethod.GET, path: 'grantable-scopes', permission: 'apikey.write' },
    create: { method: RequestMethod.POST, path: '/', permission: 'apikey.write' },
    list: { method: RequestMethod.GET, path: '/', permission: 'apikey.write' },
    listWorkspace: { method: RequestMethod.GET, path: 'workspace', permission: 'apikey.manage' },
    get: { method: RequestMethod.GET, path: ':id', permission: 'apikey.write' },
    update: { method: RequestMethod.PATCH, path: ':id', permission: 'apikey.write' },
    disable: { method: RequestMethod.POST, path: 'disable', permission: 'apikey.write' },
    enable: { method: RequestMethod.POST, path: 'enable', permission: 'apikey.write' },
    remove: { method: RequestMethod.POST, path: 'delete', permission: 'apikey.write' },
  };

  const handlerNames = (): string[] =>
    Object.getOwnPropertyNames(ApiKeysController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof proto[name] === 'function');

  it('exposes exactly the documented routes', () => {
    expect(handlerNames().sort()).toEqual(Object.keys(routes).sort());
  });

  it('has no revoke route any more: a key is disabled or deleted', () => {
    expect(handlerNames()).not.toContain('revoke');
  });

  it('has no per-id lifecycle routes any more: disable, enable and delete take a list of ids in the body', () => {
    const lifecycle = ['disable', 'enable', 'remove'];
    for (const name of lifecycle) {
      expect(Reflect.getMetadata(PATH_METADATA, proto[name])).not.toContain(':id');
    }
    // Nothing is DELETE any more: a body on DELETE is dropped by proxies, so delete is a POST
    const methods = handlerNames().map(
      (name) => Reflect.getMetadata(METHOD_METADATA, proto[name]) as RequestMethod,
    );
    expect(methods).not.toContain(RequestMethod.DELETE);
    // The only :id routes left are the read and the rename/scopes edit
    const withId = handlerNames().filter((name) =>
      String(Reflect.getMetadata(PATH_METADATA, proto[name])).includes(':id'),
    );
    expect(withId.sort()).toEqual(['get', 'update']);
  });

  it('mounts under api-keys', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ApiKeysController)).toBe('api-keys');
  });

  describe.each(Object.entries(routes))('%s', (name, expected) => {
    it('has the route and HTTP method of the plan', () => {
      expect(Reflect.getMetadata(METHOD_METADATA, proto[name])).toBe(expected.method);
      expect(Reflect.getMetadata(PATH_METADATA, proto[name])).toBe(expected.path);
    });

    it(`requires ${expected.permission} and nothing else`, () => {
      expect(
        reflector.getAllAndOverride(WorkspacePermissions, [proto[name], ApiKeysController]),
      ).toEqual([expected.permission]);
    });

    it('is never open to API keys: keys cannot manage keys', () => {
      expect(
        reflector.getAllAndOverride(ApiKeyAccess, [proto[name], ApiKeysController]),
      ).toBeUndefined();
      expect(
        reflector.getAllAndOverride(ApiKeyOnly, [proto[name], ApiKeysController]),
      ).toBeUndefined();
    });
  });

  it('declares the static routes before :id so they are not read as ids', () => {
    const order = handlerNames();
    expect(order.indexOf('grantableScopes')).toBeLessThan(order.indexOf('get'));
    expect(order.indexOf('listWorkspace')).toBeLessThan(order.indexOf('get'));
  });

  describe('events', () => {
    const config = (name: string) =>
      Reflect.getMetadata(PUBLISH_EVENT_KEY, proto[name]) as
        | (PublishEventConfig & { event: unknown })
        | undefined;

    it('create publishes api_key.created', () => {
      expect(config('create')?.event).toBe(EVENT_CATALOG.api_key.created);
    });

    it.each([
      ['update', EVENT_CATALOG.api_key.updated],
      ['disable', EVENT_CATALOG.api_key.disabled],
      ['enable', EVENT_CATALOG.api_key.enabled],
      ['remove', EVENT_CATALOG.api_key.deleted],
    ] as const)('%s publishes its event through the interceptor, so the row keeps ip, user agent and request id', (name, event) => {
      expect(config(name)?.event).toBe(event);
    });

    it('an update that changes nothing publishes nothing: it has skipWhen', () => {
      expect(config('update')?.skipWhen).toEqual(expect.any(Function));
    });

    it.each(['disable', 'enable', 'remove'])(
      '%s publishes one event per affected key: it fans out and has no skipWhen',
      (name) => {
        expect(config(name)?.fanOut).toEqual(expect.any(Function));
        expect(config(name)?.skipWhen).toBeUndefined();
      },
    );

    it('no other route publishes an event', () => {
      const published = ['create', 'update', 'disable', 'enable', 'remove'];
      const others = handlerNames().filter((name) => !published.includes(name));
      expect(others.filter((name) => config(name))).toEqual([]);
    });

    it('survives a failed request: the extractors get no result and must not throw', () => {
      for (const name of ['create', 'update', 'disable', 'enable', 'remove']) {
        const extractors = config(name);
        expect(() => extractors?.resourceId?.(undefined)).not.toThrow();
        expect(() => extractors?.metadata?.({}, undefined)).not.toThrow();
        expect(() => extractors?.skipWhen?.(undefined)).not.toThrow();
        expect(() => extractors?.fanOut?.(undefined)).not.toThrow();
        expect(extractors?.resourceId?.(undefined)).toBeUndefined();
      }
    });

    it.each(['disable', 'enable', 'remove'])(
      '%s keeps only public facts of each key in its event, and takes the resource id from the key, not the route',
      (name) => {
        // What an event item is: the facts the service reports for a changed key
        const item = { id: 'k-1', name: 'CI', publicId: 'a'.repeat(12), lastChars: 'xyz' };

        expect(config(name)?.resourceId?.(item)).toBe('k-1');
        expect(config(name)?.metadata?.({}, item)).toEqual({
          keyId: 'k-1',
          keyPublicId: 'a'.repeat(12),
          name: 'CI',
        });
        expect(JSON.stringify(config(name)?.metadata?.({}, item))).not.toContain('xyz');
        expect(config(name)?.resourceIdFromRoute).toBeUndefined();
      },
    );

    it('keeps lastChars out of every event', () => {
      const result = { id: 'k-1', publicId: 'a'.repeat(12), lastChars: 'xyz' } as ApiKeyDto;
      const created = { apiKey: result, token: 'oasm_aaaaaaaaaaaa_' + 'b'.repeat(40) + 'xyz' };

      for (const name of ['disable', 'enable', 'remove', 'update']) {
        expect(JSON.stringify(config(name)?.metadata?.({}, result) ?? {})).not.toContain('xyz');
      }
      expect(JSON.stringify(config('create')?.metadata?.({}, created) ?? {})).not.toContain('xyz');
      expect(JSON.stringify(config('create')?.metadata?.({}, created) ?? {})).not.toContain('lastChars');
    });

    it('names the key the same way in every event: keyId and keyPublicId, never publicId', () => {
      const result = { id: 'k-1', publicId: 'a'.repeat(12), scopes: ['asset.read'], expiresAt: null } as ApiKeyDto;
      const created = { apiKey: result, token: 'oasm_aaaaaaaaaaaa_' + 'b'.repeat(43) };

      expect(config('create')?.metadata?.({}, created)).toEqual({
        keyId: 'k-1',
        keyPublicId: 'a'.repeat(12),
        scopes: ['asset.read'],
        neverExpires: true,
      });
      for (const name of ['disable', 'enable', 'remove']) {
        expect(
          config(name)?.metadata?.({}, { id: 'k-1', publicId: 'a'.repeat(12), name: 'CI' }),
        ).not.toHaveProperty('publicId');
      }
    });

    it('takes the resource id from the result and never publishes the result itself', () => {
      const created = {
        apiKey: { id: 'k-1' },
        token: 'oasm_aaaaaaaaaaaa_' + 'b'.repeat(43),
      } as unknown as CreateApiKeyResponseDto;

      expect(config('create')?.resourceId?.(created)).toBe('k-1');
      expect(config('create')?.payload).toBeUndefined();
      expect(JSON.stringify(config('create')?.metadata?.({}, created) ?? {})).not.toContain(
        created.token,
      );
    });
  });

  describe('status codes', () => {
    it.each(['disable', 'enable', 'remove'])('%s answers 200, not 201: it creates nothing', (name) => {
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto[name])).toBe(200);
    });
  });

  describe('language', () => {
    it('grantableScopes binds the user, the workspace and the request language (@I18nLang)', () => {
      const args = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        ApiKeysController,
        'grantableScopes',
      ) as Record<string, { index: number }>;

      expect(
        Object.values(args)
          .map(({ index }) => index)
          .sort(),
      ).toEqual([0, 1, 2]);
    });
  });

  describe('request hygiene', () => {
    it('create is never cached: the response carries the only copy of the token', () => {
      const headers = Reflect.getMetadata(HEADERS_METADATA, proto.create) as {
        name: string;
        value: string;
      }[];

      expect(headers).toEqual(
        expect.arrayContaining([
          { name: 'Cache-Control', value: 'no-store' },
          { name: 'Pragma', value: 'no-cache' },
        ]),
      );
    });

    it('refuses unknown body fields on create and on every PATCH through a controller interceptor', () => {
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA, ApiKeysController)).toContain(
        RejectUnknownBodyFieldsInterceptor,
      );
      expect(Reflect.getMetadata(REJECT_UNKNOWN_BODY_FIELDS_KEY, proto.create)).toBe(CreateApiKeyDto);
      expect(Reflect.getMetadata(REJECT_UNKNOWN_BODY_FIELDS_KEY, proto.update)).toBe(UpdateApiKeyDto);
    });

    it.each(['disable', 'enable', 'remove'])(
      '%s refuses unknown body fields and validates its list of ids with BulkApiKeyIdsDto',
      (name) => {
        expect(Reflect.getMetadata(REJECT_UNKNOWN_BODY_FIELDS_KEY, proto[name])).toBe(
          BulkApiKeyIdsDto,
        );
        const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, ApiKeysController, name) as Record<
          string,
          { index: number; data?: unknown }
        >;
        const paramTypes = Reflect.getMetadata('design:paramtypes', ApiKeysController.prototype, name) as unknown[];
        expect(paramTypes[0]).toBe(BulkApiKeyIdsDto);
        // The body is bound; no :id route param is
        expect(Object.keys(args).some((key) => key.startsWith(`${RouteParamtypes.PARAM}:`))).toBe(false);
        expect(Object.keys(args).some((key) => key.startsWith(`${RouteParamtypes.BODY}:`))).toBe(true);
      },
    );
  });

  describe('delegation', () => {
    const user = { id: 'user-1' } as UserContextPayload;
    const view = { id: 'k-1' } as ApiKeyDto;
    /** What the service answers for a bulk call that changed these keys. */
    const affected = (ids: string[]) => ({
      count: ids.length,
      keys: ids.map((id) => ({ id, publicId: 'a'.repeat(12), name: `key ${id}` })),
    });

    function setup() {
      const service = {
        issue: jest.fn().mockResolvedValue({ apiKey: view, token: 't' }),
        listOwn: jest.fn().mockResolvedValue([view]),
        listWorkspace: jest
          .fn()
          .mockResolvedValue({ data: [view], total: 1, page: 2, limit: 5 }),
        get: jest.fn().mockResolvedValue(view),
        update: jest.fn().mockResolvedValue({
          apiKey: view,
          nameChanged: true,
          addedScopes: ['asset.write'],
          removedScopes: ['asset.read'],
        }),
        disableMany: jest.fn().mockResolvedValue(affected(['k-1'])),
        enableMany: jest.fn().mockResolvedValue(affected(['k-1'])),
        deleteMany: jest.fn().mockResolvedValue(affected(['k-1'])),
        grantableScopes: jest
          .fn()
          .mockResolvedValue({ scopes: [], descriptions: {}, presets: {} }),
      };
      return { service, controller: new ApiKeysController(service as never) };
    }

    it('create turns the ISO expiry into a Date and forwards the caller', async () => {
      const { controller, service } = setup();

      await controller.create(
        { name: 'CI', preset: 'read', expiresAt: '2027-01-01T00:00:00.000Z' },
        user,
        'ws-1',
      );

      expect(service.issue).toHaveBeenCalledWith('ws-1', 'user-1', {
        name: 'CI',
        preset: 'read',
        scopes: undefined,
        expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      });
    });

    it('create without an expiry passes none (never expires)', async () => {
      const { controller, service } = setup();

      await controller.create({ name: 'CI', scopes: ['asset.read'] }, user, 'ws-1');

      expect(service.issue).toHaveBeenCalledWith(
        'ws-1',
        'user-1',
        expect.objectContaining({ expiresAt: undefined }),
      );
    });

    it('listWorkspace wraps the page in the paginated response', async () => {
      const { controller, service } = setup();

      const result = await controller.listWorkspace(
        { page: 2, limit: 5, memberId: 'm-1' },
        'ws-1',
      );

      expect(service.listWorkspace).toHaveBeenCalledWith('ws-1', {
        page: 2,
        limit: 5,
        memberId: 'm-1',
      });
      expect(result).toMatchObject({ data: [view], total: 1, page: 2, limit: 5, pageCount: 1 });
    });

    it('listWorkspace passes the search and status filters to the service', async () => {
      const { controller, service } = setup();

      await controller.listWorkspace(
        { page: 1, limit: 10, search: 'ci', status: 'disabled' },
        'ws-1',
      );

      expect(service.listWorkspace).toHaveBeenCalledWith('ws-1', {
        page: 1,
        limit: 10,
        memberId: undefined,
        search: 'ci',
        status: 'disabled',
      });
    });

    it.each([
      ['disable', 'disableMany'],
      ['enable', 'enableMany'],
      ['remove', 'deleteMany'],
    ] as const)(
      '%s forwards the list of ids and the caller, and answers with the count only',
      async (name, serviceMethod) => {
        const { controller, service } = setup();
        service[serviceMethod].mockResolvedValue(affected(['k-1', 'k-2']));

        const result = await controller[name]({ ids: ['k-1', 'k-2', 'k-3'] }, user, 'ws-1');

        expect(service[serviceMethod]).toHaveBeenCalledWith('ws-1', 'user-1', ['k-1', 'k-2', 'k-3']);
        // The facts of the keys ride beside the response, never in it
        expect(result).toEqual({ count: 2 });
        expect(JSON.stringify(result)).not.toContain('publicId');
      },
    );

    it.each([
      ['disable', 'disableMany', EVENT_CATALOG.api_key.disabled],
      ['enable', 'enableMany', EVENT_CATALOG.api_key.enabled],
      ['remove', 'deleteMany', EVENT_CATALOG.api_key.deleted],
    ] as const)(
      '%s fans out one event per key the service changed, and none for a no-op',
      async (name, serviceMethod, event) => {
        const { controller, service } = setup();
        const config = Reflect.getMetadata(PUBLISH_EVENT_KEY, proto[name]) as PublishEventConfig & {
          event: unknown;
        };
        service[serviceMethod].mockResolvedValue(affected(['k-1', 'k-2']));

        const result = await controller[name]({ ids: ['k-1', 'k-2', 'k-3'] }, user, 'ws-1');
        const items = config.fanOut!(result);

        expect(config.event).toBe(event);
        expect(items).toHaveLength(2);
        expect(items.map((item) => config.resourceId?.(item))).toEqual(['k-1', 'k-2']);
        expect(items.map((item) => config.metadata?.({}, item))).toEqual([
          { keyId: 'k-1', keyPublicId: 'a'.repeat(12), name: 'key k-1' },
          { keyId: 'k-2', keyPublicId: 'a'.repeat(12), name: 'key k-2' },
        ]);

        service[serviceMethod].mockResolvedValue({ count: 0, keys: [] });
        const noop = await controller[name]({ ids: ['k-1'] }, user, 'ws-1');
        expect(noop).toEqual({ count: 0 });
        expect(config.fanOut!(noop)).toEqual([]);
        // A response this controller did not build has nothing to publish either
        expect(config.fanOut!({ count: 1 })).toEqual([]);
      },
    );

    it('update answers with the key and publishes what changed, never the scopes of the request body', async () => {
      const { controller, service } = setup();
      const config = Reflect.getMetadata(PUBLISH_EVENT_KEY, proto.update) as PublishEventConfig;
      const updated = { id: 'k-1', name: 'CI', publicId: 'a'.repeat(12) } as ApiKeyDto;
      service.update.mockResolvedValue({
        apiKey: updated,
        nameChanged: true,
        addedScopes: ['asset.write'],
        removedScopes: ['asset.read'],
      });

      const result = await controller.update(
        'k-1',
        { name: 'CI', scopes: ['asset.write'] },
        user,
        'ws-1',
      );

      expect(result).toBe(updated);
      expect(service.update).toHaveBeenCalledWith(
        'ws-1',
        'user-1',
        'k-1',
        { name: 'CI', preset: undefined, scopes: ['asset.write'] },
      );
      expect(config.resourceId?.(result)).toBe('k-1');
      expect(config.metadata?.({ scopes: ['x.y'] }, result)).toEqual({
        keyId: 'k-1',
        keyPublicId: 'a'.repeat(12),
        nameChanged: true,
        addedScopes: ['asset.write'],
        removedScopes: ['asset.read'],
      });
      expect(config.skipWhen?.(result)).toBe(false);
    });

    it('update that changes nothing publishes nothing', async () => {
      const { controller, service } = setup();
      const config = Reflect.getMetadata(PUBLISH_EVENT_KEY, proto.update) as PublishEventConfig;
      service.update.mockResolvedValue({
        apiKey: { id: 'k-1' } as ApiKeyDto,
        nameChanged: false,
        addedScopes: [],
        removedScopes: [],
      });

      const result = await controller.update('k-1', { name: 'same' }, user, 'ws-1');

      expect(config.skipWhen?.(result)).toBe(true);
    });

    it('update passes a preset through', async () => {
      const { controller, service } = setup();

      await controller.update('k-1', { preset: 'read' }, user, 'ws-1');

      expect(service.update).toHaveBeenCalledWith('ws-1', 'user-1', 'k-1', {
        name: undefined,
        preset: 'read',
        scopes: undefined,
      });
    });

    it('listWorkspace answers with the page window, no search or sort echoed', async () => {
      const { controller } = setup();

      const result = await controller.listWorkspace({ page: 1, limit: 10 }, 'ws-1');

      expect(Object.keys(result).sort()).toEqual(
        ['data', 'hasNextPage', 'limit', 'page', 'pageCount', 'total'].sort(),
      );
    });

    it('get, list and grantableScopes pass the caller and the workspace', async () => {
      const { controller, service } = setup();

      await controller.list(user, 'ws-1');
      await controller.get('k-1', user, 'ws-1');
      await controller.grantableScopes(user, 'ws-1', 'vi');

      expect(service.listOwn).toHaveBeenCalledWith('ws-1', 'user-1');
      expect(service.get).toHaveBeenCalledWith('ws-1', 'user-1', 'k-1');
      expect(service.grantableScopes).toHaveBeenCalledWith('ws-1', 'user-1', 'vi');
    });

    it('grantableScopes answers in the language the request resolved to', async () => {
      const { controller, service } = setup();

      await controller.grantableScopes(user, 'ws-1', 'ja');

      expect(service.grantableScopes).toHaveBeenCalledWith('ws-1', 'user-1', 'ja');
    });
  });
});
