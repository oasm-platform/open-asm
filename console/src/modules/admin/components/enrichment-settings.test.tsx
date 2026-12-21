import type {
  EnrichmentCatalogDto,
  EnrichmentProviderDto,
  EnrichmentTargetDto,
} from '@/services/apis/gen/queries';
import { renderWithProviders, screen, waitFor, within } from '@/test/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EnrichmentSettings from './enrichment-settings';

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { updateTarget, setCredential, testProvider } = vi.hoisted(() => ({
  updateTarget: vi.fn(),
  setCredential: vi.fn(),
  testProvider: vi.fn(),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  useAdminEnrichmentControllerGetCatalog: vi.fn(),
  useAdminEnrichmentControllerUpdateTarget: () => ({ mutateAsync: updateTarget }),
  useAdminEnrichmentControllerSetCredential: () => ({ mutateAsync: setCredential }),
  useAdminEnrichmentControllerTestProvider: () => ({ mutateAsync: testProvider }),
}));

const provider = (
  id: string,
  name: string,
  enabled: boolean,
  credential?: EnrichmentProviderDto['credential'],
): EnrichmentProviderDto => ({
  id,
  name,
  enabled,
  credential,
  description: `${name} in English`,
  homepage: `https://${id}.example`,
});

const cve: EnrichmentTargetDto = {
  id: 'cve',
  enabled: true,
  cacheHours: 24,
  sampleValue: 'CVE-2021-44228',
  providers: [
    provider('cve_org', 'CVE.org', true),
    provider('cisa_kev', 'CISA KEV', true),
    provider('first_epss', 'FIRST EPSS', true),
    provider('nvd', 'NIST NVD', false, { required: false, configured: true }),
    provider('github_advisory', 'GitHub Advisory Database', false, {
      required: false,
      configured: false,
    }),
  ],
};

async function setup(targets: EnrichmentTargetDto[] = [cve]) {
  const { useAdminEnrichmentControllerGetCatalog } = await import(
    '@/services/apis/gen/queries'
  );
  vi.mocked(useAdminEnrichmentControllerGetCatalog).mockReturnValue({
    data: { targets } satisfies EnrichmentCatalogDto,
    isLoading: false,
  } as unknown as ReturnType<typeof useAdminEnrichmentControllerGetCatalog>);
  const rendered = renderWithProviders(<EnrichmentSettings />);
  await screen.findByTestId(`enrichment-target-${targets[0].id}`);
  return rendered;
}

const order = () =>
  screen
    .getAllByTestId(/^enrichment-provider-/)
    .map((row) => row.dataset.testid?.replace('enrichment-provider-', ''));

describe('EnrichmentSettings', () => {
  beforeEach(() => {
    updateTarget.mockReset().mockResolvedValue({ targets: [cve] });
    setCredential.mockReset().mockResolvedValue({ targets: [cve] });
    testProvider.mockReset();
  });

  it('lists the providers in their saved order with translated texts; Save stays off until something changes', async () => {
    await setup();

    expect(order()).toEqual(['cve_org', 'cisa_kev', 'first_epss', 'nvd', 'github_advisory']);
    expect(screen.getByText('CVE ids')).toBeInTheDocument();
    expect(screen.getByText(/the probability that the CVE is exploited/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByLabelText('NVD API key')).toHaveAttribute(
      'placeholder',
      'Saved (type to replace)',
    );
    // Only providers that take a key get a key field
    expect(screen.getByTestId('enrichment-provider-cve_org').querySelector('input')).toBeNull();
  });

  it('saves the order and switches, then only the credential that changed', async () => {
    const { user } = await setup();

    await user.click(screen.getByRole('button', { name: 'Move NIST NVD up' }));
    await user.click(screen.getByRole('switch', { name: 'Use NIST NVD' }));
    await user.type(screen.getByLabelText('GitHub token'), 'ghp_new');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(setCredential).toHaveBeenCalled());
    expect(updateTarget).toHaveBeenCalledWith({
      target: 'cve',
      data: {
        enabled: true,
        cacheHours: 24,
        providers: [
          { id: 'cve_org', enabled: true },
          { id: 'cisa_kev', enabled: true },
          { id: 'nvd', enabled: true },
          { id: 'first_epss', enabled: true },
          { id: 'github_advisory', enabled: false },
        ],
      },
    });
    expect(setCredential).toHaveBeenCalledTimes(1);
    expect(setCredential).toHaveBeenCalledWith({
      provider: 'github_advisory',
      data: { value: 'ghp_new' },
    });
  });

  it('sends null to remove a saved key, without touching the target', async () => {
    const { user } = await setup();

    const nvd = screen.getByTestId('enrichment-provider-nvd');
    await user.click(within(nvd).getByRole('button', { name: 'Remove' }));
    expect(within(nvd).getByText('Removed when you save')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(setCredential).toHaveBeenCalledWith({ provider: 'nvd', data: { value: null } }),
    );
    expect(updateTarget).not.toHaveBeenCalled();
  });

  it('shows the test result of a provider', async () => {
    testProvider.mockResolvedValue({
      result: {
        source: 'nvd',
        name: 'NIST NVD',
        status: 'error',
        error: 'nvd answered HTTP 503',
        fetchedAt: '2026-12-19T00:00:00.000Z',
      },
      durationMs: 42,
      value: 'CVE-2021-44228',
    });
    const { user } = await setup();

    const nvd = screen.getByTestId('enrichment-provider-nvd');
    await user.click(within(nvd).getByRole('button', { name: 'Test' }));

    expect(testProvider).toHaveBeenCalledWith({ target: 'cve', provider: 'nvd', data: {} });
    expect(
      await within(nvd).findByText('Failed (42 ms): nvd answered HTTP 503'),
    ).toBeInTheDocument();
  });

  it('shows a tab per target, and falls back to English texts for a target and provider without translations', async () => {
    const ip: EnrichmentTargetDto = {
      id: 'ip' as EnrichmentTargetDto['id'],
      enabled: false,
      cacheHours: 6,
      sampleValue: '192.0.2.1',
      providers: [provider('asn_lookup', 'ASN lookup', true, { required: true, configured: false })],
    };
    const { user } = await setup([cve, ip]);

    await user.click(screen.getByRole('tab', { name: 'IP' }));

    const card = await screen.findByTestId('enrichment-target-ip');
    expect(within(card).getByText('ASN lookup in English')).toBeInTheDocument();
    expect(within(card).getByText('Key required')).toBeInTheDocument();
    expect(within(card).getByLabelText('API key or token')).toBeInTheDocument();
    expect(within(card).getByText('Turn on')).toBeInTheDocument();
    expect(
      within(card).getByText(/Test looks up 192\.0\.2\.1 with the saved key/),
    ).toBeInTheDocument();
  });
});
