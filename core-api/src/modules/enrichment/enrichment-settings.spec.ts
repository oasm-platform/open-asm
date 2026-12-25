import { EnrichmentTarget } from '@/common/enums/enum';
import {
  DEFAULT_CACHE_HOURS,
  resolveProviders,
  resolveTargetSettings,
  storedCredential,
} from './enrichment-settings';
import type { EnrichmentProvider } from './enrichment.types';

const provider = (id: string, defaultEnabled: boolean) =>
  ({ id, target: EnrichmentTarget.CVE, defaultEnabled }) as EnrichmentProvider;
const providers = [provider('a', true), provider('b', false), provider('c', true)];

describe('enrichment settings', () => {
  it('keeps the saved order and appends providers it misses in their default state', () => {
    expect(
      resolveProviders(
        [{ id: 'c', enabled: false }, { id: 'gone', enabled: true }, { id: 'c', enabled: true }, null, 'x'],
        providers,
      ),
    ).toEqual([
      { id: 'c', enabled: false },
      { id: 'a', enabled: true },
      { id: 'b', enabled: false },
    ]);
  });

  it('fills in defaults and rejects an out of range cache time', () => {
    expect(resolveTargetSettings({}, EnrichmentTarget.CVE, providers)).toEqual({
      enabled: false,
      cacheHours: DEFAULT_CACHE_HOURS,
      providers: [
        { id: 'a', enabled: true },
        { id: 'b', enabled: false },
        { id: 'c', enabled: true },
      ],
    });
    expect(
      resolveTargetSettings({ enrichment: { cve: { enabled: true, cacheHours: 9999 } } }, EnrichmentTarget.CVE, providers),
    ).toMatchObject({ enabled: true, cacheHours: DEFAULT_CACHE_HOURS });
  });

  it('reads the CVE-only section of the first release until the target is saved', () => {
    const legacy = { cveEnrichment: { enabled: true, cacheHours: 5, sources: [{ id: 'b', enabled: true }] } };
    expect(resolveTargetSettings(legacy, EnrichmentTarget.CVE, providers)).toMatchObject({
      enabled: true,
      cacheHours: 5,
      providers: [{ id: 'b', enabled: true }, { id: 'a', enabled: true }, { id: 'c', enabled: true }],
    });
    expect(
      resolveTargetSettings({ ...legacy, enrichment: { cve: { enabled: false } } }, EnrichmentTarget.CVE, providers),
    ).toMatchObject({ enabled: false, cacheHours: DEFAULT_CACHE_HOURS });
  });

  it('reads a credential from the new section first, where null means removed', () => {
    const legacy = { cveEnrichment: { nvdApiKey: 'old', githubToken: 'old-gh' } };
    expect(storedCredential(legacy, 'nvd')).toBe('old');
    expect(storedCredential({ ...legacy, enrichmentCredentials: { nvd: 'new' } }, 'nvd')).toBe('new');
    expect(storedCredential({ ...legacy, enrichmentCredentials: { nvd: null } }, 'nvd')).toBeUndefined();
    expect(storedCredential({ ...legacy, enrichmentCredentials: { nvd: null } }, 'github_advisory')).toBe('old-gh');
    expect(storedCredential({}, 'osv')).toBeUndefined();
  });
});
