import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Reflector } from '@nestjs/core';
import { PUBLISH_EVENT_KEY, type PublishEventConfig } from '../event-bridge/publishing/publish-event.decorator';
import { TargetsController } from './targets.controller';

describe('TargetsController workspace permission guards', () => {
  const reflector = new Reflector();

  const cases: Array<[string, string, string[]]> = [
    ['createMultipleTargets', 'POST /bulk', ['target.write']],
    ['getTargetsInWorkspace', 'GET /', ['target.read']],
    ['exportTargetsToCSV', 'GET /export', ['target.read']],
    ['getTargetById', 'GET /:id', ['target.read']],
    ['getTargetsSummary', 'GET /summary', ['target.read']],
    ['getTargetOverview', 'GET /:id/overview', ['target.read']],
    ['getTargetRuns', 'GET /:id/runs', ['target.read']],
    ['getTargetChanges', 'GET /:id/changes', ['target.read']],
    ['deleteTarget', 'DELETE /:id', ['target.write']],
    ['reScanTarget', 'POST /:id/re-scan', ['target.write']],
    ['updateTarget', 'PATCH /:id', ['target.write']],
  ];

  it.each(cases)('%s (%s) requires %j', (method, route, keys) => {
    const handler = (TargetsController.prototype as Record<string, unknown>)[
      method
    ] as object;
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handler,
      TargetsController,
    ]);
    expect(required).toEqual(keys);
  });
});

describe('TargetsController audit wiring (M4.2 decorator events)', () => {
  const reflector = new Reflector();

  const auditConfig = (method: () => unknown) =>
    reflector.getAllAndOverride<{
      event: unknown;
      changes?: PublishEventConfig['changes'];
    }>(PUBLISH_EVENT_KEY, [method, TargetsController]);

  it.each([
    ['createMultipleTargets', 'target.created'],
    ['updateTarget', 'target.updated'],
  ] as const)('%s is wired to the %s event', (method, action) => {
    expect(auditConfig(TargetsController.prototype[method])).toEqual(
      expect.objectContaining({
        event: expect.objectContaining({ name: action }),
      }),
    );
  });

  // deleteTarget is NOT decorator-wired: its audit event (with the deleted
  // target's before-values) is written explicitly in TargetsService, where
  // the entity is still in hand — the interceptor cannot see route params or
  // the deleted row.
  it('deleteTarget is not decorator-wired (service-side audit write)', () => {
    expect(auditConfig(TargetsController.prototype.deleteTarget)).toBeUndefined();
  });

  describe('best-effort changes', () => {
    it('createMultipleTargets records the requested target values', () => {
      const changes =
        auditConfig(TargetsController.prototype.createMultipleTargets)?.changes;
      expect(
        changes?.(
          {
            targets: [
              { value: 'example.com' },
              { value: '10.0.0.0/24', type: 'CIDR' },
            ],
          },
          undefined,
        ),
      ).toEqual({ targets: { after: ['example.com', '10.0.0.0/24'] } });
    });

    it('createMultipleTargets emits no changes when no targets are present', () => {
      const changes =
        auditConfig(TargetsController.prototype.createMultipleTargets)?.changes;
      expect(changes?.({}, undefined)).toEqual({});
    });

    it('updateTarget records only the fields present in the body', () => {
      const changes =
        auditConfig(TargetsController.prototype.updateTarget)?.changes;
      expect(changes?.({ scanSchedule: 'DAILY' }, undefined)).toEqual({
        scanSchedule: { after: 'DAILY' },
      });
      expect(changes?.({}, undefined)).toEqual({});
    });
  });
});

describe('TargetsController API key allow-list', () => {
  const reflector = new Reflector();

  const allowsApiKey = (method: () => unknown): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [method, TargetsController]) === true;

  const handlerNames = (): string[] =>
    Object.getOwnPropertyNames(TargetsController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof TargetsController.prototype[name] === 'function');

  const open = ['createMultipleTargets', 'getTargetsInWorkspace', 'exportTargetsToCSV', 'getTargetRepositories', 'getTargetsSummary', 'getTargetOverview', 'getTargetRuns', 'getTargetChanges', 'getTargetById', 'deleteTarget', 'reScanTarget', 'updateTarget'];

  it.each(open)('%s is open to API keys', (method) => {
    expect(allowsApiKey(TargetsController.prototype[method])).toBe(true);
  });

  it('opens no other route to API keys', () => {
    const opened = handlerNames()
      .filter((name) => allowsApiKey(TargetsController.prototype[name]))
      .sort();

    expect(opened).toEqual([...open].sort());
  });
});

describe('TargetsController.exportTargetsToCSV', () => {
  const exportWith = async (targets: unknown[]) => {
    const targetsService = {
      exportTargetsForCSV: jest.fn().mockResolvedValue(targets),
    };
    const controller = new TargetsController(
      targetsService as never,
      {} as never,
      {} as never,
    );
    const res = { setHeader: jest.fn(), send: jest.fn() };
    await controller.exportTargetsToCSV('ws-1', res as never);
    return (res.send.mock.calls[0][0] as string).split('\n');
  };

  it('neutralises a formula target value without adding a column or row', async () => {
    const lines = await exportWith([
      {
        value: "=cmd|' /C calc'!A0\n=1+1",
        type: 'DOMAIN',
        lastDiscoveredAt: new Date(2026, 0, 2),
        createdAt: new Date(2026, 2, 3),
      },
    ]);

    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      '"\'=cmd|\' /C calc\'!A0 =1+1","DOMAIN","02-01-2026","03-03-2026"',
    );
  });

  it('quotes a value that holds a comma and a double quote', async () => {
    const [, row] = await exportWith([
      { value: 'a",b', type: 'DOMAIN', lastDiscoveredAt: null, createdAt: null },
    ]);

    expect(row).toBe('"a"",b","DOMAIN","",""');
  });
});
