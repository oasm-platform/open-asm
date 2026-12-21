import { encrypt } from '@/common/utils/encryption.util';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import type { DataSource } from 'typeorm';
import {
  EncryptionUpgradeService,
  SECRET_COLUMNS,
} from './encryption-upgrade.service';
import type { WorkspaceEncryptionService } from './workspace-encryption.service';

describe('EncryptionUpgradeService', () => {
  beforeEach(() => {
    jest.spyOn(RedisLockService, 'current', 'get').mockReturnValue({
      withLock: (_key: string, _ttl: number, action: () => Promise<unknown>) =>
        action(),
    } as unknown as RedisLockService);
  });

  it('re-encrypts job configs, reaching their workspace through the asset target', async () => {
    // Encrypted with the KEK although the workspace has a DEK: rewritten.
    const stored = { apiKey: encrypt('k'), rate: 5 };
    const query = jest.fn((sql: string): Promise<unknown> => {
      if (sql.includes('FROM jobs')) {
        return Promise.resolve([{ id: 'job-1', workspaceId: 'ws-1', value: stored }]);
      }
      if (sql.startsWith('UPDATE "jobs"')) return Promise.resolve([[], 1]);
      return Promise.resolve([]);
    });
    const service = new EncryptionUpgradeService(
      { query } as unknown as DataSource,
      {
        getDEK: jest.fn().mockResolvedValue(Buffer.alloc(32)),
      } as unknown as WorkspaceEncryptionService,
    );

    const counts = await service.upgrade();

    const jobsSelect = query.mock.calls.find(([sql]) => sql.includes('FROM jobs'));
    expect(jobsSelect?.[0]).toMatch(/JOIN targets/);
    const update = query.mock.calls.find(([sql]) => sql.startsWith('UPDATE "jobs"'));
    expect(update).toBeDefined();
    expect(counts?.reencrypted).toBe(1);
  });

  it('rotates workspace proxy credentials', () => {
    for (const name of ['username', 'password']) {
      const column = SECRET_COLUMNS.find(
        (c) => c.table === 'workspace_proxies' && c.column === name,
      );
      expect(column).toMatchObject({ jsonb: false });

      const reencrypt = jest.fn((v: string) => `${v}:new`);
      expect(column?.map('v2:old', reencrypt)).toBe('v2:old:new');
      expect(reencrypt).toHaveBeenCalledTimes(1);

      reencrypt.mockClear();
      expect(column?.map(null, reencrypt)).toBeNull();
      expect(reencrypt).not.toHaveBeenCalled();
    }
  });

  it('rotates each workspace proxy header value', () => {
    const column = SECRET_COLUMNS.find(
      (c) => c.table === 'workspace_proxies' && c.column === 'headers',
    );
    expect(column).toMatchObject({ jsonb: true });
    const reencrypt = jest.fn((v: string) => `${v}:new`);
    expect(
      column?.map(
        [
          { name: 'X-A', value: 'v2:a' },
          { name: 'X-B', value: 'v2:b' },
        ],
        reencrypt,
      ),
    ).toEqual([
      { name: 'X-A', value: 'v2:a:new' },
      { name: 'X-B', value: 'v2:b:new' },
    ]);
    expect(column?.map(null, reencrypt)).toBeNull();
  });

  it('rotates the mail password and every enrichment credential in system settings', () => {
    const column = SECRET_COLUMNS.find(
      (c) => c.table === 'system_configs' && c.column === 'settings',
    );
    const reencrypt = jest.fn((v: string) => `${v}:new`);
    expect(
      column?.map(
        {
          mailServer: { host: 'smtp', password: 'v2:pw' },
          enrichment: { cve: { enabled: true } },
          enrichmentCredentials: { nvd: 'v2:nvd', github_advisory: null },
          cveEnrichment: { enabled: true, nvdApiKey: 'v2:old-nvd' },
        },
        reencrypt,
      ),
    ).toEqual({
      mailServer: { host: 'smtp', password: 'v2:pw:new' },
      enrichment: { cve: { enabled: true } },
      enrichmentCredentials: { nvd: 'v2:nvd:new', github_advisory: null },
      cveEnrichment: { enabled: true, nvdApiKey: 'v2:old-nvd:new' },
    });
    expect(reencrypt).toHaveBeenCalledTimes(3);

    const plain = { auth: { allowSignUp: true } };
    expect(column?.map(plain, reencrypt)).toBe(plain);
    expect(column?.map(null, reencrypt)).toBeNull();
  });
});
