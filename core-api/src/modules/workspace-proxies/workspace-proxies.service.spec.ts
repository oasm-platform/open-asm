import { ConflictError, InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { WorkspaceEncryptionService } from '@/services/workspace-encryption/workspace-encryption.service';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import type { Tool } from '../tools/entities/tools.entity';
import { WorkersService } from '../workers/workers.service';
import { ProxyProtocol, WorkspaceProxy } from './entities/workspace-proxy.entity';
import {
  CREDENTIALS_PAIR_REQUIRED,
  HEADER_VALUE_REQUIRED,
  HEADERS_INVALID,
  HEADERS_SOCKS5,
  USERNAME_COLON,
} from './proxy-validation';
import {
  CLEAR_CREDENTIALS_CONFLICT,
  WorkspaceProxiesService,
} from './workspace-proxies.service';
import { PROXY_NAME_MAX } from './workspace-proxy.constants';

// No tool is built in; tests that need one swap the module's list.
let mockBuiltInTools: Tool[] = [];
jest.mock('../tools/tools-provider/built-in-tools', () => ({
  get builtInTools() {
    return mockBuiltInTools;
  },
}));

const WS = 'ws-1';
const OTHER_WS = 'ws-2';

const row = (over: Partial<WorkspaceProxy> = {}): WorkspaceProxy =>
  ({
    id: 'p-1',
    workspaceId: WS,
    name: 'Office',
    protocol: ProxyProtocol.HTTP,
    host: 'proxy.example.com',
    port: 8080,
    username: null,
    password: null,
    headers: null,
    enabled: false,
    createdBy: 'u-1',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...over,
  }) as WorkspaceProxy;

describe('WorkspaceProxiesService', () => {
  let service: WorkspaceProxiesService;
  let rows: WorkspaceProxy[];
  let repo: Record<string, jest.Mock>;
  let lockQb: Record<string, jest.Mock>;
  let encryption: { encrypt: jest.Mock; decrypt: jest.Mock };
  let connectors: { getAllConnectors: jest.Mock };
  let workers: { countUpstreamEligible: jest.Mock };
  let dataSource: { transaction: jest.Mock };

  // Mimics findOne/count/exists by matching every `where` field
  const matches = (where: Record<string, unknown>) => (r: WorkspaceProxy) =>
    Object.entries(where).every(
      ([k, v]) => (r as unknown as Record<string, unknown>)[k] === v,
    );

  beforeEach(async () => {
    rows = [];
    lockQb = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      getMany: jest.fn(() =>
        Promise.resolve(rows.filter((r) => r.workspaceId === WS)),
      ),
    };
    repo = {
      findOne: jest.fn(({ where }) =>
        Promise.resolve(rows.find(matches(where)) ?? null),
      ),
      count: jest.fn(({ where }) =>
        Promise.resolve(rows.filter(matches(where)).length),
      ),
      exists: jest.fn(({ where }) =>
        Promise.resolve(rows.some(matches(where))),
      ),
      findAndCount: jest.fn(({ where }) => {
        const found = rows.filter(matches({ workspaceId: where.workspaceId }));
        return Promise.resolve([found, found.length]);
      }),
      create: jest.fn((v: Partial<WorkspaceProxy>) => v),
      save: jest.fn((v) =>
        Promise.resolve({
          id: 'new-id',
          createdAt: new Date('2026-02-01'),
          updatedAt: new Date('2026-02-01'),
          enabled: false,
          ...v,
        }),
      ),
      update: jest.fn(
        (criteria: Record<string, unknown>, patch: Partial<WorkspaceProxy>) => {
          const hit = rows.filter(matches(criteria));
          hit.forEach((r) => Object.assign(r, patch));
          return Promise.resolve({ affected: hit.length });
        },
      ),
      remove: jest.fn((v) => Promise.resolve(v)),
      createQueryBuilder: jest.fn(() => lockQb),
    };
    encryption = {
      encrypt: jest.fn((_ws: string, t: string) => Promise.resolve(`enc(${t})`)),
      decrypt: jest.fn((_ws: string, c: string) =>
        Promise.resolve(c.replace(/^enc\((.*)\)$/, '$1')),
      ),
    };
    connectors = {
      getAllConnectors: jest.fn(() => [
        { slug: 'nmap', egress: 'direct' },
        { slug: 'nuclei' },
        { slug: 'katana', egress: 'proxy' },
      ]),
    };
    workers = { countUpstreamEligible: jest.fn().mockResolvedValue(3) };
    dataSource = {
      transaction: jest.fn((cb: (m: unknown) => unknown) =>
        cb({ getRepository: () => repo }),
      ),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        WorkspaceProxiesService,
        { provide: getRepositoryToken(WorkspaceProxy), useValue: repo },
        { provide: WorkspaceEncryptionService, useValue: encryption },
        { provide: ConnectorRegistryService, useValue: connectors },
        { provide: WorkersService, useValue: workers },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();
    service = moduleRef.get(WorkspaceProxiesService);
  });

  const createDto = {
    name: 'Office',
    protocol: ProxyProtocol.HTTP,
    host: 'Proxy.Example.COM.',
    port: 8080,
  };

  describe('create', () => {
    it('stores ciphertext, never plaintext', async () => {
      const res = await service.create(
        WS,
        { ...createDto, username: 'u', password: 'p' },
        'u-1',
      );

      const saved = repo.save.mock.calls[0][0];
      expect(saved).toMatchObject({
        workspaceId: WS,
        username: 'enc(u)',
        password: 'enc(p)',
        createdBy: 'u-1',
      });
      expect(encryption.encrypt).toHaveBeenCalledWith(WS, 'u');
      expect(encryption.encrypt).toHaveBeenCalledWith(WS, 'p');
      expect(res.hasCredentials).toBe(true);
      expect(Object.keys(res)).not.toContain('username');
      expect(Object.keys(res)).not.toContain('password');
      expect(JSON.stringify(res)).not.toContain('enc(');
    });

    it('encrypts each header value and answers only the names', async () => {
      const res = await service.create(
        WS,
        { ...createDto, headers: [{ name: 'X-Session', value: 's3cret' }] },
        'u-1',
      );

      expect(repo.save.mock.calls[0][0].headers).toEqual([
        { name: 'X-Session', value: 'enc(s3cret)' },
      ]);
      expect(res.headerNames).toEqual(['X-Session']);
      expect(JSON.stringify(res)).not.toContain('s3cret');
    });

    it('stores no headers as null', async () => {
      const res = await service.create(WS, createDto, 'u-1');
      expect(repo.save.mock.calls[0][0].headers).toBeNull();
      expect(res.headerNames).toEqual([]);
    });

    it.each([
      [
        'headers on a socks5 proxy',
        { protocol: ProxyProtocol.SOCKS5, headers: [{ name: 'X-A', value: '1' }] },
        HEADERS_SOCKS5,
      ],
      [
        'a header without a value',
        { headers: [{ name: 'X-A' }] },
        HEADER_VALUE_REQUIRED,
      ],
      // Re-checked here because the service is reachable without the DTO pipe
      [
        'a reserved header',
        { headers: [{ name: 'Host', value: 'x' }] },
        HEADERS_INVALID,
      ],
    ])('refuses %s', async (_, over, message) => {
      await expect(
        service.create(WS, { ...createDto, ...over }, 'u-1'),
      ).rejects.toThrow(new InvalidInputError(message));
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('lowercases the host and strips one trailing dot', async () => {
      const res = await service.create(WS, createDto, 'u-1');
      expect(repo.save.mock.calls[0][0].host).toBe('proxy.example.com');
      expect(res.host).toBe('proxy.example.com');
      expect(res.hasCredentials).toBe(false);
    });

    it('re-checks the host outside the DTO', async () => {
      await expect(
        service.create(WS, { ...createDto, host: '127.0.0.1' }, 'u-1'),
      ).rejects.toThrow(new InvalidInputError('Proxy host is not allowed'));
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects a bad credential pair', async () => {
      await expect(
        service.create(WS, { ...createDto, username: 'u' }, 'u-1'),
      ).rejects.toThrow(new InvalidInputError(CREDENTIALS_PAIR_REQUIRED));
      await expect(
        service.create(
          WS,
          { ...createDto, username: 'a:b', password: 'p' },
          'u-1',
        ),
      ).rejects.toThrow(new InvalidInputError(USERNAME_COLON));
      expect(encryption.encrypt).not.toHaveBeenCalled();
    });

    it('refuses the 51st proxy', async () => {
      rows = Array.from({ length: 50 }, (_, i) =>
        row({ id: `p-${i}`, name: `n${i}` }),
      );
      await expect(service.create(WS, createDto, 'u-1')).rejects.toThrow(
        new ConflictError('A workspace can have at most 50 proxies'),
      );
      expect(lockQb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('refuses a duplicate name', async () => {
      rows = [row()];
      await expect(service.create(WS, createDto, 'u-1')).rejects.toThrow(
        new ConflictError('A proxy with this name already exists'),
      );
    });

    it('maps a unique violation on save to the name conflict', async () => {
      const err = new QueryFailedError('INSERT', [], {
        code: '23505',
      } as unknown as Error);
      repo.save.mockRejectedValueOnce(err);
      await expect(service.create(WS, createDto, 'u-1')).rejects.toMatchObject({
        kind: 'conflict',
        message: 'A proxy with this name already exists',
      });
    });
  });

  describe('update', () => {
    beforeEach(() => {
      rows = [row({ username: 'enc(u)', password: 'enc(p)' })];
    });

    it('update without credentials keeps them', async () => {
      const res = await service.update(WS, 'p-1', { port: 3128 });
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'p-1', workspaceId: WS },
        { port: 3128 },
      );
      expect(rows[0]).toMatchObject({ username: 'enc(u)', password: 'enc(p)' });
      expect(res.hasCredentials).toBe(true);
      expect(encryption.encrypt).not.toHaveBeenCalled();
    });

    describe('headers', () => {
      beforeEach(() => {
        rows[0].headers = [
          { name: 'X-Session', value: 'enc(s1)' },
          { name: 'X-Country', value: 'enc(vn)' },
        ];
      });

      it('an update without headers keeps them', async () => {
        const res = await service.update(WS, 'p-1', { port: 3128 });
        expect(repo.update.mock.calls[0][1]).not.toHaveProperty('headers');
        expect(res.headerNames).toEqual(['X-Session', 'X-Country']);
      });

      // Values are write-only: the console sends the names back without them
      it('replaces the list, keeping the stored value of an entry sent without one', async () => {
        const res = await service.update(WS, 'p-1', {
          headers: [{ name: 'x-session' }, { name: 'X-New', value: 'n' }],
        });
        // The kept value is the stored ciphertext, never decrypted
        expect(repo.update.mock.calls[0][1].headers).toEqual([
          { name: 'x-session', value: 'enc(s1)' },
          { name: 'X-New', value: 'enc(n)' },
        ]);
        expect(encryption.decrypt).not.toHaveBeenCalled();
        expect(res.headerNames).toEqual(['x-session', 'X-New']);
      });

      it('clears them with an empty list', async () => {
        const res = await service.update(WS, 'p-1', { headers: [] });
        expect(repo.update.mock.calls[0][1].headers).toBeNull();
        expect(res.headerNames).toEqual([]);
      });

      it('refuses an entry without a value for a name that is not stored', async () => {
        await expect(
          service.update(WS, 'p-1', { headers: [{ name: 'X-Other' }] }),
        ).rejects.toThrow(new InvalidInputError(HEADER_VALUE_REQUIRED));
        expect(repo.update).not.toHaveBeenCalled();
      });

      it('refuses switching to socks5 while headers are stored', async () => {
        await expect(
          service.update(WS, 'p-1', { protocol: ProxyProtocol.SOCKS5 }),
        ).rejects.toThrow(new InvalidInputError(HEADERS_SOCKS5));
      });

      it('allows switching to socks5 when the same request clears them', async () => {
        await service.update(WS, 'p-1', {
          protocol: ProxyProtocol.SOCKS5,
          headers: [],
        });
        expect(repo.update.mock.calls[0][1]).toMatchObject({
          protocol: ProxyProtocol.SOCKS5,
          headers: null,
        });
      });
    });

    it('update with clearCredentials nulls both', async () => {
      const res = await service.update(WS, 'p-1', { clearCredentials: true });
      expect(repo.update.mock.calls[0][1]).toMatchObject({
        username: null,
        password: null,
      });
      expect(res.hasCredentials).toBe(false);
    });

    it('update with new credentials encrypts them', async () => {
      await service.update(WS, 'p-1', { username: 'u2', password: 'p2' });
      expect(repo.update.mock.calls[0][1]).toMatchObject({
        username: 'enc(u2)',
        password: 'enc(p2)',
      });
    });

    it('update with only username → InvalidInputError', async () => {
      await expect(
        service.update(WS, 'p-1', { username: 'u2' }),
      ).rejects.toThrow(new InvalidInputError(CREDENTIALS_PAIR_REQUIRED));
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('refuses clearCredentials together with new credentials', async () => {
      await expect(
        service.update(WS, 'p-1', {
          clearCredentials: true,
          username: 'u2',
          password: 'p2',
        }),
      ).rejects.toThrow(new InvalidInputError(CLEAR_CREDENTIALS_CONFLICT));
    });

    it('checks new credentials against the new protocol', async () => {
      rows = [row({ protocol: ProxyProtocol.SOCKS5 })];
      await expect(
        service.update(WS, 'p-1', {
          protocol: ProxyProtocol.HTTPS,
          username: 'a:b',
          password: 'p',
        }),
      ).rejects.toThrow(new InvalidInputError(USERNAME_COLON));
    });

    it('refuses switching to http while the stored username has a colon', async () => {
      rows = [
        row({
          protocol: ProxyProtocol.SOCKS5,
          username: 'enc(a:b)',
          password: 'enc(p)',
        }),
      ];
      await expect(
        service.update(WS, 'p-1', { protocol: ProxyProtocol.HTTP }),
      ).rejects.toThrow(new InvalidInputError(USERNAME_COLON));
      expect(encryption.decrypt).toHaveBeenCalledWith(WS, 'enc(a:b)');
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('allows switching to http when the stored username has no colon', async () => {
      rows = [row({ protocol: ProxyProtocol.SOCKS5, username: 'enc(ab)', password: 'enc(p)' })];
      const res = await service.update(WS, 'p-1', {
        protocol: ProxyProtocol.HTTP,
      });
      expect(res.protocol).toBe(ProxyProtocol.HTTP);
    });

    it('normalises an updated host and re-checks it', async () => {
      await service.update(WS, 'p-1', { host: 'NEW.example.org.' });
      expect(repo.update.mock.calls[0][1].host).toBe('new.example.org');
      await expect(
        service.update(WS, 'p-1', { host: 'localhost' }),
      ).rejects.toThrow(new InvalidInputError('Proxy host is not allowed'));
    });

    it('refuses renaming onto another proxy name', async () => {
      rows.push(row({ id: 'p-2', name: 'Taken' }));
      await expect(
        service.update(WS, 'p-1', { name: 'Taken' }),
      ).rejects.toThrow(
        new ConflictError('A proxy with this name already exists'),
      );
    });

    it('never writes enabled, so a concurrent toggle is not reverted', async () => {
      // findOne hands back a copy: the row as read, before the toggle below
      repo.findOne.mockImplementationOnce(({ where }) =>
        Promise.resolve({ ...rows.find(matches(where))!, enabled: true }),
      );
      rows[0].enabled = false;
      const res = await service.update(WS, 'p-1', {
        name: 'Renamed',
        protocol: ProxyProtocol.SOCKS5,
        host: 'other.example.com',
        port: 1,
        username: 'u2',
        password: 'p2',
      });
      for (const [, patch] of repo.update.mock.calls) {
        expect(Object.keys(patch)).not.toContain('enabled');
      }
      expect(repo.save).not.toHaveBeenCalled();
      expect(rows[0].enabled).toBe(false);
      expect(res.enabled).toBe(false);
    });

    it('a row deleted after the read yields NotFoundError and no insert', async () => {
      const stale = { ...rows[0] };
      repo.findOne.mockResolvedValueOnce(stale);
      rows = [];
      await expect(
        service.update(WS, 'p-1', { port: 3128, username: 'u', password: 'p' }),
      ).rejects.toThrow(new NotFoundError('Proxy not found'));
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'p-1', workspaceId: WS },
        expect.any(Object),
      );
      expect(repo.save).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(rows).toEqual([]);
    });

    it('an update with nothing to change writes nothing', async () => {
      const res = await service.update(WS, 'p-1', {});
      expect(repo.update).not.toHaveBeenCalled();
      expect(res.id).toBe('p-1');
    });
  });

  describe('scoping', () => {
    it('scopes every lookup by workspace', async () => {
      rows = [row()];
      await service.update(WS, 'p-1', { port: 1 });
      expect(repo.findOne).toHaveBeenCalledWith({
        where: { id: 'p-1', workspaceId: WS },
      });

      await expect(
        service.update(OTHER_WS, 'p-1', { port: 1 }),
      ).rejects.toThrow(new NotFoundError('Proxy not found'));
      await expect(service.remove(OTHER_WS, 'p-1')).rejects.toThrow(
        new NotFoundError('Proxy not found'),
      );
      expect(repo.findOne).toHaveBeenCalledWith({
        where: { id: 'p-1', workspaceId: OTHER_WS },
      });
      expect(repo.remove).not.toHaveBeenCalled();
    });

    it('remove deletes the workspace row', async () => {
      rows = [row()];
      await service.remove(WS, 'p-1');
      expect(repo.remove).toHaveBeenCalledWith(rows[0]);
    });

    it('setEnabled on another workspace id → NotFoundError', async () => {
      rows = [row({ workspaceId: OTHER_WS })];
      await expect(service.setEnabled(WS, 'p-1', true)).rejects.toThrow(
        new NotFoundError('Proxy not found'),
      );
      expect(lockQb.where).toHaveBeenCalledWith(
        'p.workspaceId = :workspaceId',
        { workspaceId: WS },
      );
    });
  });

  describe('setEnabled', () => {
    it('refuses enabling an 11th', async () => {
      rows = Array.from({ length: 11 }, (_, i) =>
        row({ id: `p-${i}`, name: `n${i}`, enabled: i < 10 }),
      );
      await expect(service.setEnabled(WS, 'p-10', true)).rejects.toThrow(
        new ConflictError('At most 10 proxies can be enabled at once'),
      );
      expect(lockQb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(dataSource.transaction).toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('locks rows in id order so concurrent toggles cannot deadlock', async () => {
      rows = [row({ id: 'p-1', name: 'n1' })];

      await service.setEnabled(WS, 'p-1', true);

      expect(lockQb.orderBy).toHaveBeenCalledWith('p.id', 'ASC');
      expect(lockQb.orderBy.mock.invocationCallOrder[0]).toBeLessThan(
        lockQb.setLock.mock.invocationCallOrder[0],
      );
    });

    it('enables the 10th and lets an enabled proxy be re-enabled', async () => {
      rows = Array.from({ length: 10 }, (_, i) =>
        row({ id: `p-${i}`, name: `n${i}`, enabled: i < 9 }),
      );
      const res = await service.setEnabled(WS, 'p-9', true);
      expect(res.enabled).toBe(true);
      rows[9].enabled = true;
      await expect(service.setEnabled(WS, 'p-0', true)).resolves.toMatchObject(
        { enabled: true },
      );
    });

    it('disabling is never capped', async () => {
      rows = Array.from({ length: 10 }, (_, i) =>
        row({ id: `p-${i}`, name: `n${i}`, enabled: true }),
      );
      const res = await service.setEnabled(WS, 'p-3', false);
      expect(res.enabled).toBe(false);
    });
  });

  describe('list', () => {
    it('returns paged responses without credential fields', async () => {
      rows = [row({ username: 'enc(u)', password: 'enc(p)' })];
      const res = await service.list(WS, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
      });
      expect(res.total).toBe(1);
      expect(res.data[0].hasCredentials).toBe(true);
      expect(Object.keys(res.data[0])).not.toContain('username');
      expect(Object.keys(res.data[0])).not.toContain('password');
      expect(JSON.stringify(res)).not.toContain('enc(');
      expect(repo.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workspaceId: WS },
          skip: 0,
          take: 10,
        }),
      );
    });

    it('falls back to createdAt for a sortBy that is not a listed column', async () => {
      await service.list(WS, { page: 1, limit: 10, sortBy: 'password' });
      expect(repo.findAndCount.mock.calls[0][0].order).toEqual({
        createdAt: 'ASC',
        id: 'ASC',
      });
    });
  });

  describe('support', () => {
    it('reports enabled count, unsupported tools and eligible workers', async () => {
      rows = [row({ enabled: true }), row({ id: 'p-2', enabled: false })];
      const res = await service.support(WS);
      expect(res.enabledCount).toBe(1);
      expect(res.eligibleWorkerCount).toBe(3);
      expect(workers.countUpstreamEligible).toHaveBeenCalledWith(WS);
      expect(res.unsupportedTools).toContain('nmap');
      expect(res.unsupportedTools).not.toContain('nuclei');
      expect(res.unsupportedTools).not.toContain('katana');
      // The Obscura screenshot connector runs behind the egress proxy.
      expect(res.unsupportedTools).not.toContain('screenshot');
    });

    it('lists the built-in tools as unsupported', async () => {
      mockBuiltInTools = [{ name: 'host-probe' } as Tool];
      try {
        const res = await service.support(WS);
        expect(res.unsupportedTools).toContain('host-probe');
      } finally {
        mockBuiltInTools = [];
      }
    });
  });

  describe('importMany', () => {
    const entry = {
      name: 'A',
      protocol: 'http',
      host: 'proxy.example.com',
      port: 8080,
    };

    // Saved rows become visible to later entries, as in the database
    const persistSaves = () =>
      repo.save.mockImplementation((v: Partial<WorkspaceProxy>) => {
        const saved = row({ ...v, id: `id-${rows.length}` });
        rows.push(saved);
        return Promise.resolve(saved);
      });

    it('creates valid entries and reports invalid ones', async () => {
      const res = await service.importMany(
        WS,
        [
          entry,
          { ...entry, name: 'B', host: '127.0.0.1' },
          { ...entry, name: 'C', port: 70000 },
        ],
        'u-1',
      );

      expect(res.createdCount).toBe(1);
      expect(res.failedCount).toBe(2);
      expect(res.results[0]).toMatchObject({ index: 0, status: 'created', name: 'A' });
      expect(res.results[0].proxy?.enabled).toBe(false);
      expect(res.results[1]).toMatchObject({
        index: 1,
        status: 'failed',
        name: 'B',
        error: 'Invalid proxy fields: host',
      });
      expect(res.results[2].error).toBe('Invalid proxy fields: port');
    });

    it('rejects non-object entries per entry', async () => {
      const res = await service.importMany(WS, [null, 'x', 1, []], 'u-1');

      expect(res.failedCount).toBe(4);
      for (const result of res.results) {
        expect(result.error).toBe('Invalid proxy fields: entry');
      }
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('ignores extra properties and creates disabled', async () => {
      const res = await service.importMany(
        WS,
        [{ ...entry, enabled: true, id: 'x', createdBy: 'evil' }],
        'u-1',
      );

      expect(res.results[0].status).toBe('created');
      const created = repo.create.mock.calls[0][0];
      expect(created).not.toHaveProperty('enabled');
      expect(created).not.toHaveProperty('id');
      expect(created.createdBy).toBe('u-1');
    });

    it('reports a duplicate name inside the file', async () => {
      persistSaves();
      const res = await service.importMany(WS, [entry, entry], 'u-1');

      expect(res.results[0].status).toBe('created');
      expect(res.results[1]).toMatchObject({
        status: 'failed',
        error: 'A proxy with this name already exists',
      });
    });

    it('reports the cap per entry', async () => {
      rows = Array.from({ length: 49 }, (_, i) =>
        row({ id: `p-${i}`, name: `P${i}` }),
      );
      persistSaves();
      const res = await service.importMany(
        WS,
        [entry, { ...entry, name: 'B' }],
        'u-1',
      );

      expect(res.results[0].status).toBe('created');
      expect(res.results[1].error).toBe(
        'A workspace can have at most 50 proxies',
      );
    });

    it('reports domain errors per entry', async () => {
      const res = await service.importMany(
        WS,
        [{ ...entry, username: 'u' }],
        'u-1',
      );

      expect(res.results[0].error).toBe(CREDENTIALS_PAIR_REQUIRED);
    });

    it('maps unexpected errors to a generic message', async () => {
      encryption.encrypt.mockRejectedValueOnce(new Error('kms down secret=abc'));
      const res = await service.importMany(
        WS,
        [{ ...entry, username: 'u', password: 'pw-123' }, { ...entry, name: 'B' }],
        'u-1',
      );

      expect(res.results[0].error).toBe('Proxy could not be created');
      expect(res.results[1].status).toBe('created');
      const text = JSON.stringify(res);
      expect(text).not.toContain('abc');
      expect(text).not.toContain('pw-123');
    });

    it('never returns credentials or header values', async () => {
      const secret = {
        username: 'alice',
        password: 'pw-123',
        headers: [{ name: 'X-A', value: 'hv-456' }],
      };
      const res = await service.importMany(
        WS,
        [
          { ...entry, ...secret },
          { ...entry, ...secret, name: 'B', port: 0 },
        ],
        'u-1',
      );

      expect(res.createdCount).toBe(1);
      const text = JSON.stringify(res);
      for (const value of ['alice', 'pw-123', 'hv-456']) {
        expect(text).not.toContain(value);
      }
    });

    it('logs the kind and code of an unexpected error, never its message', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const dbError = new QueryFailedError('INSERT', ['pw-123'], {
        code: '57P01',
        message: 'terminating connection secret=abc',
      } as never);
      repo.save.mockRejectedValueOnce(dbError);
      await service.importMany(WS, [entry], 'u-1');

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls[0]);
      expect(logged).toContain('QueryFailedError');
      expect(logged).toContain('57P01');
      expect(logged).not.toContain('abc');
      expect(logged).not.toContain('pw-123');
      warn.mockRestore();
    });

    it.each([
      ['a null header', [null]],
      ['a reserved header', [{ name: 'Host', value: 'secret-hv' }]],
      ['a header value with a newline', [{ name: 'X-A', value: 'secret-hv\n' }]],
    ])('reports %s as the headers field without its value', async (_, headers) => {
      const res = await service.importMany(WS, [{ ...entry, headers }], 'u-1');

      expect(res.results[0].error).toBe('Invalid proxy fields: headers');
      expect(JSON.stringify(res)).not.toContain('secret-hv');
    });

    it('measures the echoed name like the validator does', async () => {
      // 100 emoji: 100 characters, 200 UTF-16 code units
      const name = '🙂'.repeat(PROXY_NAME_MAX);
      const res = await service.importMany(WS, [{ ...entry, name }], 'u-1');

      expect(res.results[0]).toMatchObject({ status: 'created', name });
    });

    it('echoes only acceptable names', async () => {
      const res = await service.importMany(
        WS,
        [
          { ...entry, name: 42 },
          { ...entry, name: 'x'.repeat(PROXY_NAME_MAX + 1) },
        ],
        'u-1',
      );

      expect(res.results.map((r) => r.name)).toEqual([undefined, undefined]);
      expect(res.failedCount).toBe(2);
    });
  });
});
