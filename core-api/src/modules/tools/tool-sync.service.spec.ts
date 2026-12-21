import * as fs from 'fs/promises';
import { Logger } from '@nestjs/common';
import { FindOperator, type DataSource, type Repository } from 'typeorm';
import { DataKind, TargetType, ToolCategory, WorkerType } from '@/common/enums/enum';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import type { StorageService } from '../storage/storage.service';
import type { Tool } from './entities/tools.entity';
import type { WorkspaceTool } from './entities/workspace-tools.entity';
import { isIP } from 'node:net';
import { IPV6_LITERAL_PATTERNS, ToolSyncService } from './tool-sync.service';
import { categorySpec } from './tool-categories';

// No tool is built in; tests that need one swap the module's list.
let mockBuiltInTools: Tool[] = [];
jest.mock('./tools-provider/built-in-tools', () => ({
  get builtInTools() {
    return mockBuiltInTools;
  },
}));

// NOTE: module-level `jest.mock('fs/promises')` is unreliable here — the SWC
// transform hoists `require()` above the `jest.mock()` call, so the service
// captures the real module. We instead spy on the shared module object.
const readFileSpy = jest.spyOn(fs, 'readFile');

const PNG_B64 = Buffer.from('fake-png-bytes').toString('base64');

/** Minimal connector manifest entry with sensible defaults. */
const connector = (over: Record<string, unknown>): Record<string, unknown> => ({
  slug: 'nessus',
  description: 'desc',
  version: '1.0.0',
  author: 'oasm',
  capabilities: [{ name: 'vulnerabilities', targetTypes: ['domain', 'ip', 'cidr'] }],
  ...over,
});

type Row = Partial<Tool> & { id: string; name?: string };

interface Harness {
  service: ToolSyncService;
  insertCalls: Array<{ values: Row[]; overwrite: string[] }>;
  rowByName: (name: string) => Row | undefined;
  uploadFile: jest.Mock;
  deleteFile: jest.Mock;
  setManifest: (connectors: Array<Record<string, unknown>>) => void;
  seed: (row: Row) => void;
  deletedToolIds: string[];
  setRawManifest: (raw: string) => void;
  lockHeldElsewhere: (key: string) => void;
  managerQuery: jest.Mock;
  /** `query` of the manager inside `dataSource.transaction`, its own mock. */
  txQuery: jest.Mock;
}

/**
 * In-memory fake of the tools repository. Emulates the two TypeORM behaviours
 * this service depends on: upsert-by-name via QueryBuilder, and `save()`
 * persisting explicit `null` (not undefined). A column omitted from the insert
 * is materialised as SQL NULL, matching the real Postgres column (no DEFAULT).
 */
const createHarness = (): Harness => {
  const db = new Map<string, Row>();
  const insertCalls: Array<{ values: Row[]; overwrite: string[] }> = [];
  const deletedToolIds: string[] = [];

  const applyInsert = (values: Row[], overwrite: string[]): void => {
    for (const value of values) {
      const existing = [...db.values()].find((r) => r.name === value.name);
      if (existing) {
        for (const key of overwrite) {
          (existing as Record<string, unknown>)[key] = (value as Record<string, unknown>)[key] ?? null;
        }
      } else {
        const created: Row = { ...value };
        if (!('logoUrl' in created)) (created as Record<string, unknown>).logoUrl = null;
        db.set(created.id, created);
      }
    }
  };

  const makeBuilder = (): Record<string, jest.Mock> => {
    let mode: 'insert' | 'delete' | null = null;
    let values: Row[] = [];
    let overwrite: string[] = [];
    const builder: Record<string, jest.Mock> = {};
    builder.insert = jest.fn(() => {
      mode = 'insert';
      return builder;
    });
    builder.delete = jest.fn(() => {
      mode = 'delete';
      return builder;
    });
    builder.orUpdate = jest.fn((opts: { overwrite: string[] }) => {
      overwrite = opts.overwrite;
      return builder;
    });
    builder.values = jest.fn((v: Row[]) => {
      values = v;
      return builder;
    });
    builder.where = jest.fn(() => builder);
    builder.execute = jest.fn(() => {
      if (mode === 'insert') {
        insertCalls.push({ values, overwrite });
        applyInsert(values, overwrite);
      }
      return Promise.resolve({});
    });
    return builder;
  };

  const toolsRepository = {
    find: jest.fn((opts?: { where?: Record<string, unknown> }): Promise<Row[]> => {
      const where = opts?.where ?? {};
      const nameOp = where.name;
      if (nameOp instanceof FindOperator) {
        const names = (nameOp.value as string[]) ?? [];
        return Promise.resolve(
          [...db.values()].filter((r) => r.name !== undefined && names.includes(r.name)).map((r) => ({ ...r })),
        );
      }
      let rows = [...db.values()];
      if ('type' in where) rows = rows.filter((r) => r.type === where.type);
      if ('isOfficialSupport' in where) rows = rows.filter((r) => r.isOfficialSupport === where.isOfficialSupport);
      // Copies, like rows read from a database: changing one is not a write.
      return Promise.resolve(rows.map((r) => ({ ...r })));
    }),
    save: jest.fn((entity: Row) => {
      const merged: Row = { ...(db.get(entity.id) ?? {}), ...entity };
      db.set(entity.id, merged);
      return Promise.resolve(merged);
    }),
    createQueryBuilder: jest.fn(() => makeBuilder()),
    delete: jest.fn((arg: string | { id: FindOperator<string> }) => {
      if (typeof arg === 'string') {
        deletedToolIds.push(arg);
        db.delete(arg);
        return Promise.resolve();
      }
      if (arg?.id instanceof FindOperator) {
        for (const id of arg.id.value as string[]) {
          deletedToolIds.push(id);
          db.delete(id);
        }
      }
      return Promise.resolve();
    }),
  };

  const managerQuery = jest.fn((_sql: string, _params?: unknown[]): Promise<unknown[]> => Promise.resolve([]));
  const workspaceToolRepository = {
    manager: { query: managerQuery },
    createQueryBuilder: jest.fn(() => makeBuilder()),
    delete: jest.fn(() => Promise.resolve(undefined)),
  };

  const heldLocks = new Set<string>();
  const redisLockService = {
    withLock: jest.fn((key: string, _ttl: number, fn: () => Promise<unknown>) =>
      heldLocks.has(key) ? Promise.resolve(null) : fn(),
    ),
  };
  jest
    .spyOn(RedisLockService, 'current', 'get')
    .mockReturnValue(redisLockService as unknown as RedisLockService);

  const uploadFile = jest.fn(() => Promise.resolve({ path: 'system/connectors/x.png' }));
  const deleteFile = jest.fn(() => Promise.resolve());
  const storageService = { uploadFile, deleteFile };

  // A transaction restores every tool row when its callback throws, like a
  // Postgres rollback (the jobs live outside this fake; their SQL is recorded).
  // Its manager has its own `query` mock, so SQL sent outside the transaction
  // (through `managerQuery`) is told apart.
  const txQuery = jest.fn((_sql: string, _params?: unknown[]): Promise<unknown[]> => Promise.resolve([]));
  const dataSource = {
    query: jest.fn(() => Promise.resolve([])),
    transaction: jest.fn(async (fn: (manager: unknown) => Promise<unknown>) => {
      const snapshot = new Map([...db].map(([id, row]) => [id, { ...row }]));
      const manager = {
        save: (_target: unknown, entity: Row) => toolsRepository.save(entity),
        query: txQuery,
      };
      try {
        return await fn(manager);
      } catch (error) {
        db.clear();
        for (const [id, row] of snapshot) db.set(id, row);
        throw error;
      }
    }),
  };

  const service = new ToolSyncService(
    toolsRepository as unknown as Repository<Tool>,
    workspaceToolRepository as unknown as Repository<WorkspaceTool>,
    storageService as unknown as StorageService,
    dataSource as unknown as DataSource,
  );

  let manifestRaw = JSON.stringify({ connectors: [] });
  readFileSpy.mockImplementation(() => Promise.resolve(manifestRaw));

  return {
    service,
    insertCalls,
    rowByName: (name: string): Row | undefined => [...db.values()].find((r) => r.name === name),
    uploadFile,
    deleteFile,
    deletedToolIds,
    seed: (row: Row) => {
      db.set(row.id, row);
    },
    setManifest: (connectors: Array<Record<string, unknown>>) => {
      manifestRaw = JSON.stringify({ connectors });
    },
    setRawManifest: (raw: string) => {
      manifestRaw = raw;
    },
    lockHeldElsewhere: (key: string) => {
      heldLocks.add(key);
    },
    managerQuery,
    txQuery,
  };
};

/**
 * No tool is built in any more; the built-in sync path is exercised with a
 * test-only entry in the mocked list for the duration of a test.
 */
const withBuiltInFixture = (): void => {
  beforeEach(() => {
    mockBuiltInTools = [{
      name: 'host-probe',
      categories: [
        categorySpec(ToolCategory.SCREENSHOT, [TargetType.DOMAIN, TargetType.IP, TargetType.CIDR], {
          inputs: [DataKind.WEB],
          produces: [],
        }),
      ],
      description: 'Test-only built-in tool.',
      logoUrl: '/static/images/host-probe.png',
      version: '1.0.0',
      command: 'host-probe {{value}}',
    }];
  });
  afterEach(() => {
    mockBuiltInTools = [];
  });
};

const runConnectorSync = (service: ToolSyncService): Promise<string[] | undefined> =>
  (service as unknown as { syncConnectorTools: () => Promise<string[] | undefined> }).syncConnectorTools();

/** The conversion's job updates must not run outside its transaction. */
const expectNoJobUpdateOutsideTx = (h: Harness): void => {
  const outside = h.managerQuery.mock.calls
    .map(([q]) => String(q))
    .filter((q) => q.includes('SET "inputs"') || q.includes('SET "command" = NULL'));
  expect(outside).toEqual([]);
};

describe('ToolSyncService connector logo synchronization', () => {
  withBuiltInFixture();

  beforeEach(() => {
    // Re-arm the module-level fs spy (never restoreAllMocks — that would also
    // restore readFileSpy and make the service read the real manifest).
    readFileSpy.mockReset();
  });

  it('S1: connector without logo gets NULL logoUrl and no upload', async () => {
    // Arrange
    const h = createHarness();
    h.setManifest([connector({ slug: 'gau' })]);

    // Act
    await runConnectorSync(h.service);

    // Assert
    const gau = h.rowByName('gau');
    expect(gau).toBeDefined();
    expect(gau!.logoUrl).toBeNull();
    expect(gau!.logoUrl).not.toBe('');
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it('S2: connector with logo keeps the /connectors path and uploads the PNG once', async () => {
    // Arrange
    const h = createHarness();
    h.setManifest([connector({ slug: 'nessus', logo: PNG_B64 })]);

    // Act
    await runConnectorSync(h.service);

    // Assert
    expect(h.rowByName('nessus')!.logoUrl).toBe('/connectors/nessus.png');
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.uploadFile).toHaveBeenCalledWith('connectors/nessus.png', expect.any(Buffer), 'system');
  });

  it('S3: logo removed between syncs clears the column and deletes the stored object once', async () => {
    // Arrange
    const h = createHarness();
    h.setManifest([connector({ slug: 'nessus', logo: PNG_B64 })]);
    await runConnectorSync(h.service);
    expect(h.rowByName('nessus')!.logoUrl).toBe('/connectors/nessus.png');
    h.uploadFile.mockClear();
    h.deleteFile.mockClear();
    h.setManifest([connector({ slug: 'nessus' })]);

    // Act
    await runConnectorSync(h.service);

    // Assert
    expect(h.rowByName('nessus')!.logoUrl).toBeNull();
    expect(h.deleteFile).toHaveBeenCalledTimes(1);
    expect(h.deleteFile).toHaveBeenCalledWith('connectors/nessus.png', 'system');
  });

  it('S4: repeated logo-less sync is idempotent and built-in logo paths are untouched', async () => {
    // Arrange
    const h = createHarness();
    h.setManifest([connector({ slug: 'gau' })]);

    // Act
    await h.service.onModuleInit();

    // Assert (built-in regression)
    const builtInInsert = h.insertCalls.find((c) => c.values.some((v) => v.type === WorkerType.BUILT_IN));
    expect(builtInInsert).toBeDefined();
    expect(builtInInsert!.values.find((v) => v.name === 'host-probe')!.logoUrl).toBe('/static/images/host-probe.png');
    expect(h.rowByName('gau')!.logoUrl).toBeNull();
    expect(h.deleteFile).not.toHaveBeenCalled();

    // Act (second, identical sync)
    await h.service.onModuleInit();

    // Assert (no spurious delete, row unchanged)
    expect(h.deleteFile).not.toHaveBeenCalled();
    expect(h.rowByName('gau')!.logoUrl).toBeNull();
  });

  it('S5: storage delete failure is swallowed, row still cleared', async () => {
    // Arrange
    const h = createHarness();
    h.setManifest([connector({ slug: 'nessus', logo: PNG_B64 })]);
    await runConnectorSync(h.service);
    h.deleteFile.mockRejectedValueOnce(new Error('boom'));
    h.setManifest([connector({ slug: 'nessus' })]);

    // Act / Assert (must not reject)
    await expect(runConnectorSync(h.service)).resolves.toBeDefined();
    expect(h.rowByName('nessus')!.logoUrl).toBeNull();
    expect(h.deleteFile).toHaveBeenCalledWith('connectors/nessus.png', 'system');
  });
});

describe('ToolSyncService categories synchronization', () => {
  withBuiltInFixture();

  beforeEach(() => {
    readFileSpy.mockReset();
  });

  it('syncs every capability of a connector as an ordered category list', async () => {
    const h = createHarness();
    h.setManifest([
      connector({
        slug: 'nmap',
        capabilities: [
          { name: 'ports_scanner', targetTypes: ['domain', 'ip', 'cidr'] },
          { name: 'vulnerabilities', targetTypes: ['domain'] },
        ],
      }),
    ]);

    await runConnectorSync(h.service);

    // A manifest without inputs/produces gets each category's defaults.
    expect(h.rowByName('nmap')!.categories).toEqual([
      {
        name: ToolCategory.PORTS_SCANNER,
        targetTypes: [TargetType.DOMAIN, TargetType.IP, TargetType.CIDR],
        inputs: [DataKind.HOST],
        produces: [DataKind.SERVICE],
      },
      {
        name: ToolCategory.VULNERABILITIES,
        targetTypes: [TargetType.DOMAIN],
        inputs: [DataKind.HOST],
        produces: [DataKind.VULNERABILITY],
      },
    ]);
  });

  it('skips a connector whose capabilities declare no target types (old manifest shape)', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'old', capabilities: ['vulnerabilities'] })]);

    await runConnectorSync(h.service);

    expect(h.rowByName('old')).toBeUndefined();
  });

  it('skips a connector whose capability this platform does not know', async () => {
    const h = createHarness();
    h.setManifest([
      connector({ slug: 'future', capabilities: [{ name: 'quantum', targetTypes: ['ip'] }] }),
      connector({ slug: 'gitleaks', capabilities: [{ name: 'secrets', targetTypes: ['git_org'] }] }),
    ]);

    await runConnectorSync(h.service);

    expect(h.rowByName('future')).toBeUndefined();
    expect(h.rowByName('gitleaks')!.categories).toEqual([
      {
        name: ToolCategory.VULNERABILITIES,
        targetTypes: [TargetType.GIT_ORG],
        inputs: [DataKind.REPOSITORY],
        produces: [DataKind.VULNERABILITY],
      },
    ]);
  });

  it('updates an existing row when the manifest narrows a category target types', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'katana' })]);
    await runConnectorSync(h.service);

    h.setManifest([
      connector({ slug: 'katana', capabilities: [{ name: 'vulnerabilities', targetTypes: ['domain'] }] }),
    ]);
    await runConnectorSync(h.service);

    expect(h.rowByName('katana')!.categories).toEqual([
      {
        name: ToolCategory.VULNERABILITIES,
        targetTypes: [TargetType.DOMAIN],
        inputs: [DataKind.HOST],
        produces: [DataKind.VULNERABILITY],
      },
    ]);
  });

  // A connector this platform cannot read (e.g. a newer manifest) is skipped,
  // not treated as removed: deleting it would cascade to its config profiles
  // (credentials) and jobs.
  it('keeps an existing connector that a later manifest makes unusable', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'katana' })]);
    await runConnectorSync(h.service);
    expect(h.rowByName('katana')).toBeDefined();

    h.setManifest([
      connector({ slug: 'katana', capabilities: [{ name: 'quantum', targetTypes: ['ip'] }] }),
      connector({ slug: 'gau' }),
    ]);
    await runConnectorSync(h.service);

    expect(h.rowByName('katana')).toBeDefined();
    expect(h.rowByName('gau')).toBeDefined();
  });

  // A renamed connector keeps the rows of its old slug: jobs, findings and
  // saved workflows reference them, and deleting one cascades.
  describe('formerSlugs', () => {
    const obscura = (over: Record<string, unknown> = {}) =>
      connector({
        slug: 'obscura',
        formerSlugs: ['screenshot'],
        capabilities: [{ name: 'screenshot', targetTypes: ['domain', 'ip', 'cidr'] }],
        ...over,
      });

    it('keeps the row of a former slug and adds the new slug beside it', async () => {
      const h = createHarness();
      h.seed({ id: 'old-id', name: 'screenshot', type: WorkerType.CONNECTOR });
      h.setManifest([obscura()]);

      await runConnectorSync(h.service);

      expect(h.rowByName('screenshot')).toEqual(expect.objectContaining({ id: 'old-id' }));
      expect(h.rowByName('obscura')).toBeDefined();
      expect(h.rowByName('obscura')!.id).not.toBe('old-id');
      expect(h.deletedToolIds).not.toContain('old-id');
    });

    it('does not create a row for a former slug nobody ever had', async () => {
      const h = createHarness();
      h.setManifest([obscura()]);

      await runConnectorSync(h.service);

      expect(h.rowByName('obscura')).toBeDefined();
      expect(h.rowByName('screenshot')).toBeUndefined();
    });

    it('converts a former built-in row in place under its old name', async () => {
      const h = createHarness();
      h.seed({
        id: 'old-id',
        name: 'screenshot',
        type: WorkerType.BUILT_IN,
        isBuiltIn: true,
        command: 'screenshot {{value}}',
      });
      h.setManifest([obscura()]);

      await h.service.onModuleInit();

      expect(h.rowByName('screenshot')).toEqual(
        expect.objectContaining({ id: 'old-id', type: WorkerType.CONNECTOR, command: null }),
      );
      expect(h.rowByName('obscura')!.id).not.toBe('old-id');
    });
  });

  it('upserts built-in tools with their declared categories', async () => {
    const h = createHarness();

    await h.service.onModuleInit();

    const builtIns = h.insertCalls.find((c) => c.values.some((v) => v.type === WorkerType.BUILT_IN))!;
    expect(builtIns.overwrite).toContain('categories');
    expect(builtIns.overwrite).not.toContain('category');
    expect(builtIns.values.find((v) => v.name === 'host-probe')!.categories).toEqual([
      {
        name: ToolCategory.SCREENSHOT,
        targetTypes: [TargetType.DOMAIN, TargetType.IP, TargetType.CIDR],
        inputs: [DataKind.WEB],
        produces: [],
      },
    ]);
  });
});

describe('ToolSyncService built-in to connector conversion', () => {
  beforeEach(() => readFileSpy.mockReset());

  // A built-in that ships as a connector keeps its row (and so its jobs and
  // pipeline steps): the connector sync must run before the orphan cleanup,
  // which would otherwise delete the row and cascade to everything on it.
  it('converts a built-in row in place when its slug moves to the manifest', async () => {
    const h = createHarness();
    h.seed({ id: 'naabu-id', name: 'naabu', type: WorkerType.BUILT_IN, isBuiltIn: true, command: 'naabu -host {{target}}' });
    h.setManifest([connector({ slug: 'naabu', preinstalled: true })]);

    await h.service.onModuleInit();

    expect(h.rowByName('naabu')).toEqual(
      expect.objectContaining({ id: 'naabu-id', type: WorkerType.CONNECTOR, isBuiltIn: false, command: null }),
    );
    expect(h.deletedToolIds).not.toContain('naabu-id');
  });

  it('upserts no built-in row when no tool is built in', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'gau' })]);

    await h.service.onModuleInit();

    expect(h.insertCalls.some((c) => c.values.some((v) => v.type === WorkerType.BUILT_IN))).toBe(false);
    expect(h.rowByName('gau')).toBeDefined();
  });

  it('still deletes a built-in that is neither declared nor in the manifest', async () => {
    const h = createHarness();
    h.seed({ id: 'old-id', name: 'retired-tool', type: WorkerType.BUILT_IN, isBuiltIn: true });

    await h.service.onModuleInit();

    expect(h.rowByName('retired-tool')).toBeUndefined();
  });

  // Until the connector sync converts it, an upgraded install still has
  // subfinder/httpx/naabu as BUILT_IN rows; deleting them would cascade to
  // their jobs, vulnerabilities and tags.
  it('keeps an unconverted built-in when another replica holds the connector-sync lock', async () => {
    const h = createHarness();
    h.seed({ id: 'naabu-id', name: 'naabu', type: WorkerType.BUILT_IN, isBuiltIn: true });
    h.setManifest([connector({ slug: 'naabu', preinstalled: true })]);
    h.lockHeldElsewhere('connector-sync');

    await h.service.onModuleInit();

    expect(h.rowByName('naabu')).toEqual(expect.objectContaining({ id: 'naabu-id', type: WorkerType.BUILT_IN }));
    expect(h.deletedToolIds).not.toContain('naabu-id');
  });

  it('keeps an unconverted built-in when the manifest cannot be parsed', async () => {
    const h = createHarness();
    h.seed({ id: 'naabu-id', name: 'naabu', type: WorkerType.BUILT_IN, isBuiltIn: true });
    h.setRawManifest('{ not json');

    await h.service.onModuleInit();

    expect(h.rowByName('naabu')).toBeDefined();
    expect(h.deletedToolIds).not.toContain('naabu-id');
  });

  it('keeps a built-in whose manifest entry is skipped for unsupported capabilities', async () => {
    const h = createHarness();
    h.seed({ id: 'naabu-id', name: 'naabu', type: WorkerType.BUILT_IN, isBuiltIn: true });
    h.setManifest([
      connector({ slug: 'naabu', capabilities: [{ name: 'quantum', targetTypes: ['ip'] }] }),
      connector({ slug: 'gau' }),
    ]);

    await h.service.onModuleInit();

    expect(h.rowByName('naabu')).toBeDefined();
    expect(h.deletedToolIds).not.toContain('naabu-id');
  });

  // A job created before the upgrade carries the CLI template; the dispatch
  // filter treats `command IS NOT NULL` as built-in. In-progress and retryable
  // failed jobs go back to PENDING later (rejoin, stale-worker sweep), so
  // every such job is cleared, whatever its status.
  // Decision 1 (#974 phase 2): the built-in screenshot becomes the preinstalled
  // Obscura connector under the same slug, so its id, jobs and steps stay.
  it('converts the built-in screenshot row in place to the preinstalled connector', async () => {
    const h = createHarness();
    h.seed({
      id: 'screenshot-id',
      name: 'screenshot',
      type: WorkerType.BUILT_IN,
      isBuiltIn: true,
      command: 'screenshot {{value}}',
    });
    h.setManifest([
      connector({
        slug: 'screenshot',
        preinstalled: true,
        capabilities: [{ name: 'screenshot', targetTypes: ['domain', 'ip'], inputs: ['web'], produces: [] }],
      }),
    ]);

    await h.service.onModuleInit();

    expect(h.rowByName('screenshot')).toEqual(
      expect.objectContaining({ id: 'screenshot-id', type: WorkerType.CONNECTOR, isBuiltIn: false, command: null }),
    );
    expect(h.deletedToolIds).not.toContain('screenshot-id');
    const sql = h.txQuery.mock.calls.map(([q]) => String(q));
    expect(sql.some((q) => q.includes('SET "command" = NULL'))).toBe(true);
    expectNoJobUpdateOutsideTx(h);
    const backfill = (h.managerQuery.mock.calls as unknown as Array<[string, unknown[]]>).find(([q]) =>
      q.includes('INSERT INTO "workspace_tools"'),
    );
    expect(backfill?.[1]).toEqual([WorkerType.CONNECTOR, ['screenshot']]);
  });

  // A screenshot job created by the built-in has no inputs; the connector
  // needs the same web URL a new job gets from the planner (step-inputs.ts).
  it('gives the converted screenshot jobs the web URL as connector inputs before clearing their command', async () => {
    const h = createHarness();
    h.seed({ id: 'screenshot-id', name: 'screenshot', type: WorkerType.BUILT_IN, isBuiltIn: true });
    h.setManifest([connector({ slug: 'screenshot', preinstalled: true })]);

    await h.service.onModuleInit();

    const sql = h.txQuery.mock.calls.map(([q]) => String(q));
    const inputs = sql.findIndex((q) => q.includes('SET "inputs"'));
    const command = sql.findIndex((q) => q.includes('SET "command" = NULL'));
    expect(inputs).toBeGreaterThanOrEqual(0);
    expect(inputs).toBeLessThan(command);
    expect(h.txQuery.mock.calls[inputs]).toEqual([expect.any(String), ['screenshot-id', 'screenshot']]);
    expectNoJobUpdateOutsideTx(h);
  });

  // Without a good HTTP response the first UPDATE leaves inputs NULL; with the
  // command cleared the connector would refuse the job forever, so those jobs
  // get https://<host>[:port] instead, in the same transaction.
  it('gives converted screenshot jobs never probed an https fallback target', async () => {
    const h = createHarness();
    h.seed({ id: 'screenshot-id', name: 'screenshot', type: WorkerType.BUILT_IN, isBuiltIn: true });
    h.setManifest([connector({ slug: 'screenshot', preinstalled: true })]);

    await h.service.onModuleInit();

    const sql = h.txQuery.mock.calls.map(([q]) => String(q));
    const web = sql.findIndex((q) => q.includes('SET "inputs"') && q.includes('http_responses'));
    const fallback = sql.findIndex((q) => q.includes('SET "inputs"') && !q.includes('http_responses'));
    const command = sql.findIndex((q) => q.includes('SET "command" = NULL'));
    expect(web).toBeGreaterThanOrEqual(0);
    expect(fallback).toBeGreaterThan(web);
    expect(fallback).toBeLessThan(command);
    expect(sql[fallback]).toContain(`'https://'`);
    // 80 → http://host, 443 → https://host, any other port kept on https.
    expect(sql[fallback]).toContain(`WHEN 80 THEN 'http://'`);
    expect(sql[fallback]).toContain('IN (80, 443)');
    // Only an IPv6 literal is bracketed, with the same test in both URLs.
    const ipv6 = IPV6_LITERAL_PATTERNS.map((p) => `a."value" ~ '${p}'`).join(' AND ');
    for (const statement of [sql[web], sql[fallback]]) {
      expect(statement).toContain(`'[' || a."value" || ']'`);
      expect(statement).toContain(ipv6);
    }
    expect(sql[fallback]).toContain('"inputs" IS NULL');
    expect(h.txQuery.mock.calls[fallback][1]).toEqual(['screenshot-id', 'screenshot']);
    expectNoJobUpdateOutsideTx(h);
  });

  // A manifest that lost the entry (an older bundled manifest) must not delete
  // a former built-in: the delete cascades to its jobs and findings.
  it('keeps the screenshot row when the manifest has no screenshot entry', async () => {
    const h = createHarness();
    h.seed({ id: 'screenshot-id', name: 'screenshot', type: WorkerType.BUILT_IN, isBuiltIn: true });
    h.setManifest([connector({ slug: 'gau' })]);

    await h.service.onModuleInit();

    expect(h.rowByName('screenshot')).toBeDefined();
    expect(h.deletedToolIds).not.toContain('screenshot-id');
  });

  // The type change, the inputs and the command clear commit together: a
  // failure must leave the row BUILT_IN so the next boot converts it again
  // (`wasBuiltIn` is only true while the row is still BUILT_IN).
  it('rolls the conversion back when a job update fails, and the next sync converts', async () => {
    const h = createHarness();
    h.seed({ id: 'screenshot-id', name: 'screenshot', type: WorkerType.BUILT_IN, isBuiltIn: true, command: 'screenshot {{value}}' });
    h.setManifest([connector({ slug: 'screenshot', preinstalled: true })]);
    let failInputs = true;
    h.txQuery.mockImplementation((sql: string) =>
      failInputs && sql.includes('SET "inputs"') ? Promise.reject(new Error('deadlock detected')) : Promise.resolve([]),
    );

    await h.service.onModuleInit();
    failInputs = false;

    expect(h.rowByName('screenshot')).toEqual(
      expect.objectContaining({ id: 'screenshot-id', type: WorkerType.BUILT_IN, command: 'screenshot {{value}}' }),
    );
    const sql = () => h.txQuery.mock.calls.map(([q]) => String(q));
    expect(sql().some((q) => q.includes('SET "command" = NULL'))).toBe(false);
    expect(h.deletedToolIds).not.toContain('screenshot-id');

    await h.service.onModuleInit();

    expect(h.rowByName('screenshot')).toEqual(
      expect.objectContaining({ id: 'screenshot-id', type: WorkerType.CONNECTOR, command: null }),
    );
    // The failed web-URL UPDATE, then both inputs UPDATEs of the second run.
    expect(sql().filter((q) => q.includes('SET "inputs"'))).toHaveLength(3);
    expect(sql().some((q) => q.includes('SET "command" = NULL'))).toBe(true);
    expectNoJobUpdateOutsideTx(h);
  });

  it('clears the command of every job of the converted tool', async () => {
    const h = createHarness();
    h.seed({ id: 'naabu-id', name: 'naabu', type: WorkerType.BUILT_IN, isBuiltIn: true, command: 'naabu -host {{target}}' });
    h.setManifest([connector({ slug: 'naabu', preinstalled: true })]);

    await h.service.onModuleInit();

    expect(h.txQuery).toHaveBeenCalledWith(
      `UPDATE "jobs" SET "command" = NULL WHERE "toolId" = $1 AND "command" IS NOT NULL`,
      ['naabu-id'],
    );
    expectNoJobUpdateOutsideTx(h);
  });
});

describe('ToolSyncService preinstalled backfill', () => {
  beforeEach(() => readFileSpy.mockReset());

  const backfills = (h: Harness) =>
    h.managerQuery.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO "workspace_tools"'),
    ) as unknown as Array<[string, unknown[]]>;

  // One set-based statement for every workspace; the unique index makes a
  // second run (next boot, another replica) a no-op.
  it('installs the preinstalled connectors in every workspace with one idempotent statement', async () => {
    const h = createHarness();
    h.setManifest([
      connector({ slug: 'naabu', preinstalled: true }),
      connector({ slug: 'subfinder', preinstalled: true }),
      connector({ slug: 'nuclei' }),
    ]);

    await runConnectorSync(h.service);

    const calls = backfills(h);
    expect(calls).toHaveLength(1);
    const [sql, params] = calls[0];
    expect(sql).toContain('CROSS JOIN "workspaces"');
    expect(sql).toContain('ON CONFLICT ("toolId", "workspaceId") DO NOTHING');
    expect(params).toEqual([WorkerType.CONNECTOR, ['naabu', 'subfinder']]);
  });

  it('backfills even when every connector row is already up to date', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'naabu', preinstalled: true })]);
    await runConnectorSync(h.service);
    h.managerQuery.mockClear();

    await runConnectorSync(h.service);

    expect(backfills(h)).toHaveLength(1);
  });

  it('logs a failed backfill and still finishes the sync', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'naabu', preinstalled: true })]);
    h.managerQuery.mockImplementation((sql: string) =>
      sql.includes('INSERT INTO "workspace_tools"')
        ? Promise.reject(new Error('deadlock detected'))
        : Promise.resolve([]),
    );
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    try {
      await expect(runConnectorSync(h.service)).resolves.toEqual(['naabu']);
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining('deadlock detected'),
      );
    } finally {
      logError.mockRestore();
    }
  });

  it('writes nothing when no connector is preinstalled', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'nuclei' })]);

    await runConnectorSync(h.service);

    expect(backfills(h)).toHaveLength(0);
  });

  it('writes nothing while another replica holds the connector-sync lock', async () => {
    const h = createHarness();
    h.setManifest([connector({ slug: 'naabu', preinstalled: true })]);
    h.lockHeldElsewhere('connector-sync');

    await runConnectorSync(h.service);

    expect(backfills(h)).toHaveLength(0);
  });
});

// The SQL test stands in for `isIP(value) === 6` (step-inputs.ts `webUrl`).
// Its patterns use no syntax that differs between POSIX (`~`) and JS regexes,
// so JS evaluates them as Postgres does (the e2e checks one case for real).
describe('IPV6_LITERAL_PATTERNS', () => {
  it.each([
    '2001:db8::1',
    '::ffff:10.0.0.1',
    'fe80::1%eth0',
    '1.2.3.4:8080',
    'cafe.de:8443',
    'a.example.com:8443',
    '10.0.0.1',
    'example.com',
  ])('agrees with isIP for %s', (value) => {
    const sqlMatches = IPV6_LITERAL_PATTERNS.every((p) => new RegExp(p).test(value));
    expect(sqlMatches).toBe(isIP(value) === 6);
  });
});
