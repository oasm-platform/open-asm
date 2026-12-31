import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { parseQuery } from '@/bootstrap/query-parser';
import { ExportTargetsQueryDto } from './dto/targets.dto';
import { TargetExportField } from './targets-export';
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

  const open = ['createMultipleTargets', 'getTargetsInWorkspace', 'exportTargetsToCSV', 'getTargetRepositories', 'getTargetsSummary', 'getTargetOverview', 'getTargetRuns', 'getTargetChanges', 'getTargetById', 'deleteTarget', 'importKnownAssets', 'reScanTarget', 'updateTarget'];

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
  const target = (overrides: Record<string, unknown> = {}) => ({
    id: 't-1',
    value: 'example.com',
    type: 'DOMAIN',
    internalNetworkId: null,
    lastDiscoveredAt: new Date(2026, 0, 2),
    createdAt: new Date(2026, 2, 3),
    ...overrides,
  });

  const exportWith = async (
    targets: unknown[],
    query: Record<string, unknown> = {},
  ) => {
    const getTargetsForExport = jest.fn().mockResolvedValue(targets);
    const withListDetails = jest.fn((rows: object[]) =>
      Promise.resolve(
        rows.map((row) => ({
          ...row,
          openVulnerabilities: { critical: 2, high: 0, medium: 0, low: 0, info: 0 },
          nextScanAt: null,
          projects: [{ name: 'Alpha' }, { name: 'Beta' }],
        })),
      ),
    );
    const controller = new TargetsController(
      { getTargetsForExport } as never,
      {} as never,
      { withListDetails } as never,
    );
    const res = { setHeader: jest.fn(), send: jest.fn() };
    await controller.exportTargetsToCSV(query, 'ws-1', res as never);
    const body = res.send.mock.calls[0][0] as string;
    return {
      body,
      lines: body.split('\n'),
      headers: Object.fromEntries(res.setHeader.mock.calls as [string, unknown][]),
      getTargetsForExport,
      withListDetails,
    };
  };

  it('keeps the original columns and dates without format and fields', async () => {
    const { lines, getTargetsForExport, withListDetails } = await exportWith(
      [target()],
      { type: 'DOMAIN' },
    );

    expect(lines).toEqual([
      'value,type,lastDiscoveredAt,createdAt',
      '"example.com","DOMAIN","02-01-2026","03-03-2026"',
    ]);
    expect(getTargetsForExport).toHaveBeenCalledWith({ type: 'DOMAIN' }, 'ws-1', false);
    expect(withListDetails).not.toHaveBeenCalled();
  });

  it('neutralises a formula target value without adding a column or row', async () => {
    const { lines } = await exportWith([
      target({ value: "=cmd|' /C calc'!A0\n=1+1" }),
    ]);

    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      '"\'=cmd|\' /C calc\'!A0 =1+1","DOMAIN","02-01-2026","03-03-2026"',
    );
  });

  it('quotes a value that holds a comma and a double quote', async () => {
    const { lines } = await exportWith([
      target({ value: 'a",b', lastDiscoveredAt: null, createdAt: null }),
    ]);

    expect(lines[1]).toBe('"a"",b","DOMAIN","",""');
  });

  it('writes the chosen fields in their order, with ISO dates', async () => {
    const createdAt = new Date('2026-03-03T10:00:00.000Z');
    const { lines, getTargetsForExport } = await exportWith(
      [target({ createdAt, totalAssets: 4 })],
      { fields: ['createdAt', 'scope', 'totalAssets', 'projects', 'criticalVulnerabilities'] },
    );

    expect(lines).toEqual([
      'createdAt,scope,totalAssets,projects,criticalVulnerabilities',
      '"2026-03-03T10:00:00.000Z","EXTERNAL","4","Alpha; Beta","2"',
    ]);
    expect(getTargetsForExport).toHaveBeenCalledWith({}, 'ws-1', true);
  });

  it('loads the details of a large export in chunks', async () => {
    const { lines, withListDetails } = await exportWith(
      Array.from({ length: 1001 }, (_, i) => target({ id: `t-${i}` })),
      { fields: ['value', 'projects'] },
    );

    expect(withListDetails.mock.calls.map(([rows]) => rows.length)).toEqual([500, 500, 1]);
    expect(lines).toHaveLength(1002);
  });

  it('exports JSON with typed values and null for a missing one', async () => {
    const { body, headers } = await exportWith([target()], {
      format: 'json',
      fields: ['value', 'criticalVulnerabilities', 'projects', 'nextScanAt'],
    });

    expect(JSON.parse(body)).toEqual([
      {
        value: 'example.com',
        criticalVulnerabilities: 2,
        projects: ['Alpha', 'Beta'],
        nextScanAt: null,
      },
    ]);
    expect(headers['Content-Type']).toBe('application/json; charset=utf-8');
    expect(headers['Content-Disposition']).toBe('attachment; filename="targets_ws-1.json"');
  });

  it('exports txt as one value per line and ignores fields', async () => {
    const { body, headers, withListDetails } = await exportWith(
      [target(), target({ value: '203.0.113.0/24' })],
      { format: 'txt', fields: ['projects'] },
    );

    expect(body).toBe('example.com\n203.0.113.0/24\n');
    expect(headers['Content-Type']).toBe('text/plain; charset=utf-8');
    expect(withListDetails).not.toHaveBeenCalled();
  });
});

describe('ExportTargetsQueryDto', () => {
  const parse = (query: Record<string, unknown>) => {
    const dto = plainToInstance(ExportTargetsQueryDto, query);
    return { dto, errors: validateSync(dto) };
  };

  it('takes fields repeated and comma separated, without repeats', () => {
    const { dto, errors } = parse({ fields: ['value,type', 'type', 'id'], stale: 'true' });

    expect(errors).toHaveLength(0);
    expect(dto.fields).toEqual(['value', 'type', 'id']);
    expect(dto.stale).toBe(true);
  });

  it('takes every field repeated, more than the query parser keeps as an array', () => {
    const all = Object.values(TargetExportField);
    const { dto, errors } = parse(parseQuery(all.map((f) => `fields=${f}`).join('&')));

    expect(errors).toHaveLength(0);
    expect(dto.fields).toEqual(all);
  });

  it('treats an empty fields parameter as not given', () => {
    const { dto, errors } = parse({ fields: '' });

    expect(errors).toHaveLength(0);
    expect(dto.fields).toBeUndefined();
  });

  it.each([{ fields: 'value,password' }, { format: 'xml' }, { type: 'HOST' }])(
    'rejects %j',
    (query) => {
      expect(parse(query).errors).toHaveLength(1);
    },
  );
});
