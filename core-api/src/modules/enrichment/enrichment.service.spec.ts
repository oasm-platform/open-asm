import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { NotFoundError } from '@/common/errors/domain.errors';
import { decrypt, encrypt } from '@/common/utils/encryption.util';
import type { SystemConfigsService } from '@/modules/admin/system-configs/system-configs.service';
import type { RedisService } from '@/services/redis/redis.service';
import { EnrichmentRegistry } from './enrichment.registry';
import { EnrichmentService } from './enrichment.service';
import type {
  EnrichmentProvider,
  EnrichmentTargetDefinition,
} from './enrichment.types';
import { CveEnrichmentTarget } from './targets/cve/cve.target';
import type { CveRecordDto } from './targets/cve/dto/cve-enrichment.dto';

const CVE = 'CVE-2024-12345';
/** A second kind of value, to show the service knows nothing CVE-specific */
const IP = 'ip' as EnrichmentTarget;

type FakeProvider = EnrichmentProvider & {
  fetch: jest.Mock<ReturnType<EnrichmentProvider['fetch']>, Parameters<EnrichmentProvider['fetch']>>;
};

function fakeProvider(
  id: string,
  target: EnrichmentTarget,
  options: { defaultEnabled?: boolean; credential?: boolean } = {},
): FakeProvider {
  return {
    id,
    target,
    name: `${id} name`,
    description: `${id} description`,
    homepage: `https://${id}`,
    defaultEnabled: options.defaultEnabled ?? false,
    credential: options.credential ? { required: false, helpUrl: `https://${id}/key` } : undefined,
    pageUrl: (value: string) => `https://${id}/${value}`,
    fetch: jest.fn(),
  };
}

const ipTarget: EnrichmentTargetDefinition<{ asn: number }, { ip: string; asn?: number; from: string[] }> = {
  target: IP,
  sampleValue: '192.0.2.1',
  maxValuesPerLookup: 5,
  normalize: (value) => (/^\d+\.\d+\.\d+\.\d+$/.test(value.trim()) ? value.trim() : null),
  merge: (ip, lookups) => ({
    ip,
    asn: lookups.find((lookup) => lookup.data)?.data?.asn,
    from: lookups.map((lookup) => lookup.source),
  }),
};

describe('EnrichmentService', () => {
  let settings: Record<string, Record<string, unknown> | undefined>;
  let cache: Map<string, { value: string; ttl: number }>;
  let redis: { get: jest.Mock; setWithExpiry: jest.Mock };
  let systemConfigs: { getSettings: jest.Mock; updateSections: jest.Mock };
  let p: Record<string, FakeProvider>;
  let service: EnrichmentService;

  beforeEach(() => {
    settings = {
      enrichment: {
        cve: {
          enabled: true,
          cacheHours: 24,
          providers: [
            { id: CveSourceId.NVD, enabled: true },
            { id: CveSourceId.CVE_ORG, enabled: true },
            { id: CveSourceId.CISA_KEV, enabled: false },
          ],
        },
      },
      enrichmentCredentials: { nvd: encrypt('nvd-key') },
    };
    cache = new Map();
    redis = {
      get: jest.fn((key: string) => Promise.resolve(cache.get(key)?.value ?? null)),
      setWithExpiry: jest.fn((key: string, ttl: number, value: string) => {
        cache.set(key, { value, ttl });
        return Promise.resolve('OK');
      }),
    };
    systemConfigs = {
      getSettings: jest.fn(() => Promise.resolve(structuredClone(settings))),
      updateSections: jest.fn((sections: Record<string, Record<string, unknown>>) => {
        for (const [name, values] of Object.entries(sections)) {
          settings[name] = { ...settings[name], ...values };
        }
        return Promise.resolve();
      }),
    };
    p = {
      cve_org: fakeProvider(CveSourceId.CVE_ORG, EnrichmentTarget.CVE, { defaultEnabled: true }),
      cisa_kev: fakeProvider(CveSourceId.CISA_KEV, EnrichmentTarget.CVE, { defaultEnabled: true }),
      first_epss: fakeProvider(CveSourceId.FIRST_EPSS, EnrichmentTarget.CVE, { defaultEnabled: true }),
      nvd: fakeProvider(CveSourceId.NVD, EnrichmentTarget.CVE, { credential: true }),
      github_advisory: fakeProvider(CveSourceId.GITHUB_ADVISORY, EnrichmentTarget.CVE, { credential: true }),
      asn: fakeProvider('asn', IP, { defaultEnabled: true }),
      reputation: fakeProvider('reputation', IP, { credential: true }),
    };
    p.nvd.fetch.mockResolvedValue({ description: 'nvd', cvss: [] });
    p.cve_org.fetch.mockResolvedValue({ description: 'cna', title: 'Title' });
    p.first_epss.fetch.mockResolvedValue(null);
    p.asn.fetch.mockResolvedValue({ asn: 64500 });
    const registry = new EnrichmentRegistry(
      [new CveEnrichmentTarget(), ipTarget],
      Object.values(p),
    );
    service = new EnrichmentService(
      systemConfigs as unknown as SystemConfigsService,
      redis as unknown as RedisService,
      registry,
    );
  });

  describe('enrich', () => {
    it('does nothing while the target is off', async () => {
      (settings.enrichment!.cve as { enabled: boolean }).enabled = false;

      await expect(service.enrich(EnrichmentTarget.CVE, [CVE])).resolves.toEqual({
        enabled: false,
        records: [],
      });
      expect(p.cve_org.fetch).not.toHaveBeenCalled();
    });

    it('asks only enabled providers, in the saved order, with the decrypted credential', async () => {
      const { records } = await service.enrich<CveRecordDto>(EnrichmentTarget.CVE, [CVE.toLowerCase()]);

      expect(p.cisa_kev.fetch).not.toHaveBeenCalled();
      expect(p.nvd.fetch).toHaveBeenCalledWith(CVE, expect.objectContaining({ credential: 'nvd-key' }));
      expect(p.cve_org.fetch).toHaveBeenCalledWith(CVE, expect.objectContaining({ credential: undefined }));
      expect(records).toHaveLength(1);
      expect(records[0].details.description).toBe('nvd');
      expect(records[0].details.title).toBe('Title');
      // Never saved, so appended in their default state: EPSS on, GitHub off
      expect(records[0].sources.map((s) => [s.source, s.name])).toEqual([
        ['nvd', 'nvd name'],
        ['cve_org', 'cve_org name'],
        ['first_epss', 'first_epss name'],
      ]);
    });

    it('skips values that are not of the target kind', async () => {
      const { records } = await service.enrich(EnrichmentTarget.CVE, ['../etc/passwd', 'CVE-21-1']);

      expect(records).toEqual([]);
      expect(p.nvd.fetch).not.toHaveBeenCalled();
    });

    it("caches each answer for the target's cacheHours and reuses it", async () => {
      (settings.enrichment!.cve as { cacheHours: number }).cacheHours = 6;
      await service.enrich(EnrichmentTarget.CVE, [CVE]);
      await service.enrich(EnrichmentTarget.CVE, [CVE]);

      expect(p.nvd.fetch).toHaveBeenCalledTimes(1);
      expect(cache.get(`enrichment:v1:cve:nvd:${CVE}`)?.ttl).toBe(6 * 3600);
    });

    it('refresh skips the cache', async () => {
      await service.enrich(EnrichmentTarget.CVE, [CVE]);
      await service.enrich(EnrichmentTarget.CVE, [CVE], { refresh: true });

      expect(p.nvd.fetch).toHaveBeenCalledTimes(2);
    });

    it('reports a failing provider, caches the failure briefly and still merges the rest', async () => {
      p.nvd.fetch.mockRejectedValue(new Error('nvd answered HTTP 503'));

      const { records } = await service.enrich<CveRecordDto>(EnrichmentTarget.CVE, [CVE]);

      expect(records[0].sources[0]).toMatchObject({ source: 'nvd', status: 'error', error: 'nvd answered HTTP 503' });
      expect(records[0].details.description).toBe('cna');
      expect(cache.get(`enrichment:v1:cve:nvd:${CVE}`)?.ttl).toBe(300);
    });

    it('marks a provider without a record as not found', async () => {
      p.nvd.fetch.mockResolvedValue(null);

      const { records } = await service.enrich<CveRecordDto>(EnrichmentTarget.CVE, [CVE]);

      expect(records[0].sources[0]).toMatchObject({ status: 'not_found', url: `https://nvd/${CVE}` });
    });

    it('still answers when Redis is down', async () => {
      redis.get.mockRejectedValue(new Error('down'));
      redis.setWithExpiry.mockRejectedValue(new Error('down'));

      const { records } = await service.enrich<CveRecordDto>(EnrichmentTarget.CVE, [CVE]);

      expect(records[0].details.description).toBe('nvd');
    });

    it("caps the values per call at the target's limit", async () => {
      const ids = Array.from({ length: 30 }, (_, i) => `CVE-2024-${String(10000 + i)}`);

      const { records } = await service.enrich(EnrichmentTarget.CVE, ids);

      expect(records).toHaveLength(20);
    });

    it('serves any registered target the same way', async () => {
      settings.enrichment!.ip = { enabled: true };

      const result = await service.enrich(IP, [' 192.0.2.7 ', 'not-an-ip']);

      expect(result).toEqual({ enabled: true, records: [{ ip: '192.0.2.7', asn: 64500, from: ['asn'] }] });
      expect(cache.has('enrichment:v1:ip:asn:192.0.2.7')).toBe(true);
      expect(p.nvd.fetch).not.toHaveBeenCalled();
    });

    it('rejects a target no module registered', async () => {
      await expect(service.enrich('domain' as EnrichmentTarget, ['example.com'])).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('settings saved by the CVE-only release', () => {
    beforeEach(() => {
      settings = {
        cveEnrichment: {
          enabled: true,
          cacheHours: 12,
          sources: [{ id: 'cve_org', enabled: true }],
          nvdApiKey: encrypt('legacy-nvd'),
          githubToken: encrypt('legacy-gh'),
        },
      };
    });

    it('are used while the new section is missing', async () => {
      const { targets } = await service.catalog();
      const cve = targets.find((target) => target.id === EnrichmentTarget.CVE)!;

      expect(cve).toMatchObject({ enabled: true, cacheHours: 12 });
      expect(cve.providers[0]).toMatchObject({ id: 'cve_org', enabled: true });
      expect(cve.providers.find((x) => x.id === 'nvd')?.credential?.configured).toBe(true);

      settings.cveEnrichment!.sources = [{ id: 'nvd', enabled: true }];
      await service.enrich(EnrichmentTarget.CVE, [CVE]);
      expect(p.nvd.fetch).toHaveBeenCalledWith(CVE, expect.objectContaining({ credential: 'legacy-nvd' }));
    });

    it('stop counting once the target is saved, and a removed credential stays removed', async () => {
      await service.updateTarget(EnrichmentTarget.CVE, { enabled: false });
      await service.setCredential('nvd', null);

      const cve = (await service.catalog()).targets[0];
      expect(cve).toMatchObject({ enabled: false, cacheHours: 12 });
      expect(cve.providers.find((x) => x.id === 'nvd')?.credential?.configured).toBe(false);
      expect(cve.providers.find((x) => x.id === 'github_advisory')?.credential?.configured).toBe(true);
    });
  });

  describe('admin', () => {
    it('lists every target with its providers, without credential values', async () => {
      const { targets } = await service.catalog();

      expect(targets.map((target) => target.id)).toEqual(['cve', 'ip']);
      expect(targets[0]).toMatchObject({ enabled: true, cacheHours: 24, sampleValue: 'CVE-2021-44228' });
      expect(targets[0].providers.map((x) => [x.id, x.enabled])).toEqual([
        ['nvd', true],
        ['cve_org', true],
        ['cisa_kev', false],
        ['first_epss', true],
        ['github_advisory', false],
      ]);
      expect(targets[0].providers[0]).toEqual({
        id: 'nvd',
        name: 'nvd name',
        description: 'nvd description',
        homepage: 'https://nvd',
        enabled: true,
        credential: { required: false, helpUrl: 'https://nvd/key', configured: true },
      });
      expect(targets[0].providers[1].credential).toBeUndefined();
      expect(targets[1]).toMatchObject({ enabled: false, cacheHours: 24, sampleValue: '192.0.2.1' });
      expect(JSON.stringify(targets)).not.toContain(String(settings.enrichmentCredentials!.nvd));
    });

    it('saves one target, normalizing its providers and keeping fields left out', async () => {
      await service.updateTarget(EnrichmentTarget.CVE, {
        cacheHours: 48,
        providers: [
          { id: 'cve_org', enabled: true },
          { id: 'cve_org', enabled: false },
          { id: 'unknown', enabled: true },
          { id: 'asn', enabled: true },
        ],
      });

      expect(systemConfigs.updateSections).toHaveBeenCalledWith({
        enrichment: {
          cve: {
            enabled: true,
            cacheHours: 48,
            providers: [
              { id: 'cve_org', enabled: true },
              { id: 'cisa_kev', enabled: true },
              { id: 'first_epss', enabled: true },
              { id: 'nvd', enabled: false },
              { id: 'github_advisory', enabled: false },
            ],
          },
        },
      });
    });

    it('encrypts a credential and removes it with null', async () => {
      await service.setCredential('reputation', 'secret');
      const stored = systemConfigs.updateSections.mock.calls[0][0].enrichmentCredentials.reputation as string;
      expect(stored).not.toBe('secret');
      expect(decrypt(stored)).toBe('secret');

      await service.setCredential('reputation', null);
      expect(systemConfigs.updateSections).toHaveBeenLastCalledWith({ enrichmentCredentials: { reputation: null } });
    });

    it('refuses a credential for a provider that takes none', async () => {
      await expect(service.setCredential('cve_org', 'x')).rejects.toBeInstanceOf(NotFoundError);
      await expect(service.setCredential('nope', 'x')).rejects.toBeInstanceOf(NotFoundError);
    });

    it('tests one provider without the cache, also while the target and provider are off', async () => {
      (settings.enrichment!.cve as { enabled: boolean }).enabled = false;
      cache.set(`enrichment:v1:cve:cisa_kev:${CVE}`, { value: '{}', ttl: 1 });
      p.cisa_kev.fetch.mockResolvedValue({ title: 'KEV' });

      const result = await service.testProvider(EnrichmentTarget.CVE, 'cisa_kev', CVE.toLowerCase());

      expect(p.cisa_kev.fetch).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ value: CVE, result: { source: 'cisa_kev', status: 'ok' } });
      expect((result.record as unknown as CveRecordDto).details.title).toBe('KEV');
      expect(redis.setWithExpiry).not.toHaveBeenCalled();
    });

    it("tests the target's sample value when none or an invalid one is given", async () => {
      await service.testProvider(EnrichmentTarget.CVE, 'nvd', 'not a cve');

      expect(p.nvd.fetch).toHaveBeenCalledWith('CVE-2021-44228', expect.objectContaining({ credential: 'nvd-key' }));
    });

    it('refuses a provider of another target', async () => {
      await expect(service.testProvider(EnrichmentTarget.CVE, 'asn')).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});

describe('EnrichmentRegistry', () => {
  it('refuses a provider id registered twice', () => {
    const a = fakeProvider('dup', EnrichmentTarget.CVE);
    expect(() => new EnrichmentRegistry([new CveEnrichmentTarget()], [a, { ...a }])).toThrow(/registered twice/);
  });

  it('refuses a provider of a target nobody registered', () => {
    expect(
      () => new EnrichmentRegistry([new CveEnrichmentTarget()], [fakeProvider('x', IP)]),
    ).toThrow(/not registered/);
  });
});
