import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Reflector } from '@nestjs/core';
import { I18nContext } from 'nestjs-i18n';
import {
  PUBLISH_EVENT_KEY,
  type PublishEventConfig,
} from '../event-bridge/publishing/publish-event.decorator';
import { ProxyProtocol } from './entities/workspace-proxy.entity';
import { WorkspaceProxiesController } from './workspace-proxies.controller';

type Handler = keyof WorkspaceProxiesController;

const handlerOf = (method: Handler): object =>
  (WorkspaceProxiesController.prototype as unknown as Record<string, object>)[
    method
  ];

const publishConfig = (method: Handler) =>
  Reflect.getMetadata(PUBLISH_EVENT_KEY, handlerOf(method)) as
    | (PublishEventConfig & { event: { name: string } })
    | undefined;

const RESULT = {
  id: '6f1c2a52-6a4c-4f7e-9d51-0b1f8f6f2a10',
  name: 'Office egress',
  protocol: ProxyProtocol.HTTP,
  host: 'proxy.example.com',
  port: 8080,
  enabled: true,
  hasCredentials: true,
};

const IMPORT_RESULT = {
  createdCount: 1,
  failedCount: 1,
  results: [
    { index: 0, status: 'created', name: 'Office egress', proxy: RESULT },
    { index: 1, status: 'failed', name: 'Other', error: 'Proxy could not be created' },
  ],
};

const SECRET_USER = 'secret-user-7f3';
const SECRET_PASS = 'secret-pass-9c1';
const BODY = {
  name: 'Office egress',
  protocol: ProxyProtocol.HTTP,
  host: 'proxy.example.com',
  port: 8080,
  username: SECRET_USER,
  password: SECRET_PASS,
  clearCredentials: false,
};

describe('WorkspaceProxiesController', () => {
  const reflector = new Reflector();

  const cases: Array<[Handler, string, string[], string | undefined]> = [
    ['list', 'GET /', ['proxy.read'], undefined],
    ['support', 'GET /support', ['proxy.read'], undefined],
    ['create', 'POST /', ['proxy.write'], 'proxy.created'],
    ['update', 'PATCH /:id', ['proxy.write'], 'proxy.updated'],
    ['enable', 'POST /:id/enable', ['proxy.write'], 'proxy.enabled'],
    ['disable', 'POST /:id/disable', ['proxy.write'], 'proxy.disabled'],
    ['remove', 'DELETE /:id', ['proxy.write'], 'proxy.deleted'],
    ['import', 'POST /import', ['proxy.write'], 'proxy.imported'],
  ];

  it.each(cases)('%s (%s) requires %j', (method, _route, keys) => {
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handlerOf(method),
      WorkspaceProxiesController,
    ]);
    expect(required).toEqual(keys);
  });

  it.each(cases)('%s (%s) publishes %#', (method, _route, _keys, event) => {
    expect(publishConfig(method)?.event.name).toBe(event);
  });

  describe('changes never carry credentials', () => {
    const publishing = cases
      .filter(([, , , event]) => event !== undefined)
      .map(([method]) => method);

    it.each(publishing)('%s', (method) => {
      const config = publishConfig(method);
      for (const result of [RESULT, undefined]) {
        const changes = config?.changes?.(BODY, result) ?? {};
        const json = JSON.stringify(changes);
        expect(json).not.toContain(SECRET_USER);
        expect(json).not.toContain(SECRET_PASS);
        expect(
          Object.keys(changes).every((key) =>
            [
              'name',
              'protocol',
              'host',
              'port',
              'enabled',
              'createdCount',
              'failedCount',
              'names',
            ].includes(key),
          ),
        ).toBe(true);
      }
      expect(config?.metadata).toBeUndefined();
      expect(config?.payload).toBeUndefined();
    });
  });

  it('create records the public fields from the body', () => {
    expect(publishConfig('create')?.changes?.(BODY, RESULT)).toEqual({
      name: { after: 'Office egress' },
      protocol: { after: ProxyProtocol.HTTP },
      host: { after: 'proxy.example.com' },
      port: { after: 8080 },
    });
  });

  it('update records only the fields present in the body', () => {
    expect(
      publishConfig('update')?.changes?.(
        { port: 3128, username: SECRET_USER, password: SECRET_PASS },
        RESULT,
      ),
    ).toEqual({ port: { after: 3128 } });
  });

  it.each(['create', 'update'] as const)(
    '%s drops values the DTO would reject (failure events see the raw body)',
    (method) => {
      const changes = publishConfig(method)?.changes?.(
        {
          name: { nested: SECRET_USER },
          protocol: 'ftp',
          host: `http://${SECRET_USER}:${SECRET_PASS}@proxy.example.com`,
          port: '8080',
        },
        undefined,
      );
      expect(changes).toEqual({});
    },
  );

  it.each([
    ['enable', true],
    ['disable', false],
  ] as const)('%s records enabled=%s and the proxy name', (method, enabled) => {
    expect(publishConfig(method)?.changes?.({}, RESULT)).toEqual({
      name: { after: 'Office egress' },
      enabled: { after: enabled },
    });
    expect(publishConfig(method)?.changes?.({}, undefined)).toEqual({
      enabled: { after: enabled },
    });
  });

  it.each(['create', 'update', 'enable', 'disable'] as const)(
    '%s takes the resource id from the result',
    (method) => {
      expect(publishConfig(method)?.resourceId?.(RESULT)).toBe(RESULT.id);
    },
  );

  it('remove takes the resource id from the route', () => {
    expect(publishConfig('remove')?.resourceIdFromRoute).toBe(true);
  });

  it('passes workspace, id and user to the service', async () => {
    const service = {
      list: jest.fn().mockResolvedValue({ data: [] }),
      support: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue(RESULT),
      update: jest.fn().mockResolvedValue(RESULT),
      setEnabled: jest.fn().mockResolvedValue(RESULT),
      remove: jest.fn().mockResolvedValue(undefined),
      importMany: jest.fn().mockResolvedValue(IMPORT_RESULT),
    };
    const controller = new WorkspaceProxiesController(service as never);
    const ws = 'ws-1';
    const id = RESULT.id;

    await controller.create(BODY, ws, { id: 'user-1' } as never);
    expect(service.create).toHaveBeenCalledWith(ws, BODY, 'user-1');
    await controller.update(id, { port: 1 }, ws);
    expect(service.update).toHaveBeenCalledWith(ws, id, { port: 1 });
    await expect(controller.enable(id, ws)).resolves.toBe(RESULT);
    expect(service.setEnabled).toHaveBeenLastCalledWith(ws, id, true);
    await expect(controller.disable(id, ws)).resolves.toBe(RESULT);
    expect(service.setEnabled).toHaveBeenLastCalledWith(ws, id, false);
    await expect(controller.remove(id, ws)).resolves.toEqual({
      message: expect.any(String),
    });
    expect(service.remove).toHaveBeenCalledWith(ws, id);
    await controller.support(ws);
    expect(service.support).toHaveBeenCalledWith(ws);
    await controller.import(
      { proxies: [BODY] },
      ws,
      { id: 'user-1' } as never,
    );
    expect(service.importMany).toHaveBeenCalledWith(ws, [BODY], 'user-1');
  });

  describe('import', () => {
    afterEach(() => jest.restoreAllMocks());

    it('records counts and created names from the result only', () => {
      const changes = publishConfig('import')?.changes?.(
        { proxies: [BODY, { ...BODY, name: 'Other', host: 'h.example.com' }] },
        IMPORT_RESULT,
      );
      expect(changes).toEqual({
        createdCount: { after: 1 },
        failedCount: { after: 1 },
        names: { after: ['Office egress'] },
      });
    });

    it('records nothing without a result', () => {
      expect(publishConfig('import')?.changes?.({ proxies: [BODY] }, undefined)).toEqual({});
    });

    it('translates entry errors', async () => {
      jest.spyOn(I18nContext, 'current').mockReturnValue({
        lang: 'vi',
        service: {
          getTranslations: () => ({
            en: { errors: { proxyImportFailed: 'Proxy could not be created' } },
          }),
        },
        t: (key: string) => `vi:${key}`,
      } as never);
      const service = { importMany: jest.fn().mockResolvedValue(IMPORT_RESULT) };
      const controller = new WorkspaceProxiesController(service as never);

      const res = await controller.import(
        { proxies: [BODY, BODY] },
        'ws-1',
        { id: 'user-1' } as never,
      );

      expect(res.results[1].error).toBe('vi:errors.proxyImportFailed');
      expect(res.results[0].error).toBeUndefined();
    });

    it('translates the invalid-fields template with its fields', async () => {
      const t = jest.fn((key: string) => `vi:${key}`);
      jest.spyOn(I18nContext, 'current').mockReturnValue({
        lang: 'vi',
        service: {
          getTranslations: () => ({
            en: { errors: { proxyImportInvalidFields: 'Invalid proxy fields: {fields}' } },
          }),
        },
        t,
      } as never);
      const service = {
        importMany: jest.fn().mockResolvedValue({
          createdCount: 0,
          failedCount: 1,
          results: [
            { index: 0, status: 'failed', error: 'Invalid proxy fields: host, port' },
          ],
        }),
      };
      const controller = new WorkspaceProxiesController(service as never);

      const res = await controller.import({ proxies: [BODY] }, 'ws-1', {
        id: 'user-1',
      } as never);

      expect(res.results[0].error).toBe('vi:errors.proxyImportInvalidFields');
      expect(t).toHaveBeenCalledWith('errors.proxyImportInvalidFields', {
        args: { fields: 'host, port' },
      });
    });
  });
});
