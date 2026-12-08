import { WorkspaceEncryptionService } from '@/services/workspace-encryption/workspace-encryption.service';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ProxyProtocol, WorkspaceProxy } from './entities/workspace-proxy.entity';
import { WorkspaceProxyDispatch } from './workspace-proxy-dispatch';
import { WorkspaceProxyGate } from './workspace-proxy-gate';

const WS = 'ws-1';

const row = (i: number, over: Partial<WorkspaceProxy> = {}): WorkspaceProxy =>
  ({
    id: `p-${String(i).padStart(2, '0')}`,
    workspaceId: WS,
    name: `proxy ${i}`,
    protocol: ProxyProtocol.SOCKS5,
    host: `p${i}.example.com`,
    port: 1080,
    username: `enc(user${i})`,
    password: `enc(pass${i})`,
    headers: null,
    enabled: true,
    createdBy: null,
    createdAt: new Date(2026, 0, i + 1),
    updatedAt: new Date(2026, 0, i + 1),
    ...over,
  }) as WorkspaceProxy;

describe('workspace proxy readers', () => {
  let rows: WorkspaceProxy[];
  let repo: { find: jest.Mock; exists: jest.Mock };
  let encryption: { decrypt: jest.Mock };
  let dispatch: WorkspaceProxyDispatch;
  let gate: WorkspaceProxyGate;

  const matches = (where: Record<string, unknown>) => (r: WorkspaceProxy) =>
    Object.entries(where).every(
      ([k, v]) => (r as unknown as Record<string, unknown>)[k] === v,
    );

  beforeEach(async () => {
    rows = [];
    // Filters by `where` but ignores `take`, so the service's own cap is tested
    repo = {
      find: jest.fn(({ where }) => Promise.resolve(rows.filter(matches(where)))),
      exists: jest.fn(({ where }) => Promise.resolve(rows.some(matches(where)))),
    };
    encryption = {
      decrypt: jest.fn((_ws: string, c: string) =>
        Promise.resolve(c.replace(/^enc\((.*)\)$/, '$1')),
      ),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        WorkspaceProxyDispatch,
        WorkspaceProxyGate,
        { provide: getRepositoryToken(WorkspaceProxy), useValue: repo },
        { provide: WorkspaceEncryptionService, useValue: encryption },
      ],
    }).compile();
    dispatch = moduleRef.get(WorkspaceProxyDispatch);
    gate = moduleRef.get(WorkspaceProxyGate);
  });

  describe('WorkspaceProxyDispatch', () => {
    it('dispatch decrypts and caps at 10', async () => {
      rows = Array.from({ length: 12 }, (_, i) => row(i));
      const logSpies = (['log', 'debug', 'warn', 'error', 'verbose'] as const).map(
        (m) => jest.spyOn(Logger.prototype, m).mockImplementation(),
      );

      const wire = await dispatch.enabledForDispatch(WS);

      expect(wire).toHaveLength(10);
      expect(repo.find).toHaveBeenCalledWith({
        where: { workspaceId: WS, enabled: true },
        order: { createdAt: 'ASC', id: 'ASC' },
        take: 10,
      });
      expect(encryption.decrypt).toHaveBeenCalledTimes(20);
      expect(encryption.decrypt).toHaveBeenCalledWith(WS, 'enc(user0)');
      expect(wire[0]).toEqual({
        id: 'p-00',
        name: 'proxy 0',
        protocol: 'socks5',
        host: 'p0.example.com',
        port: 1080,
        username: 'user0',
        password: 'pass0',
      });
      expect(JSON.stringify(wire)).not.toContain('enc(');
      for (const spy of logSpies) {
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      }
    });

    it('omits credential keys for a proxy without credentials', async () => {
      rows = [row(0, { username: null, password: null })];
      const [entry] = await dispatch.enabledForDispatch(WS);
      expect(Object.keys(entry)).not.toContain('username');
      expect(Object.keys(entry)).not.toContain('password');
      expect(encryption.decrypt).not.toHaveBeenCalled();
    });

    it('decrypts the headers into the wire, and omits the key without any', async () => {
      rows = [
        row(0, {
          protocol: ProxyProtocol.HTTP,
          headers: [{ name: 'X-Session', value: 'enc(s1)' }],
        }),
        row(1, { protocol: ProxyProtocol.HTTP }),
      ];
      const [withHeaders, without] = await dispatch.enabledForDispatch(WS);
      expect(withHeaders.headers).toEqual([{ name: 'X-Session', value: 's1' }]);
      expect(Object.keys(without)).not.toContain('headers');
    });

    it('skips disabled proxies', async () => {
      rows = [row(0, { enabled: false }), row(1)];
      const wire = await dispatch.enabledForDispatch(WS);
      expect(wire.map((w) => w.id)).toEqual(['p-01']);
    });

    it('propagates a decrypt failure', async () => {
      rows = [row(0)];
      encryption.decrypt.mockRejectedValueOnce(new Error('bad tag'));
      await expect(dispatch.enabledForDispatch(WS)).rejects.toThrow('bad tag');
    });
  });

  describe('WorkspaceProxyGate', () => {
    it('gate is false with only disabled proxies', async () => {
      rows = [row(0, { enabled: false }), row(1, { enabled: false })];
      await expect(gate.hasEnabledProxies(WS)).resolves.toBe(false);
    });

    it('is true with an enabled proxy of this workspace only', async () => {
      rows = [row(0, { workspaceId: 'ws-2' })];
      await expect(gate.hasEnabledProxies(WS)).resolves.toBe(false);
      rows.push(row(1));
      await expect(gate.hasEnabledProxies(WS)).resolves.toBe(true);
    });
  });
});
