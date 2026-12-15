import { beforeEach, describe, expect, it, vi } from 'vitest';
import { within } from '@testing-library/react';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import Runs from '@/pages/jobs-registry/runs';

const { jobs } = vi.hoisted(() => ({ jobs: { value: [] as Record<string, unknown>[] } }));

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({ hasPermission: () => true, isLoading: false }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/apis/gen/queries')>();
  return {
    ...actual,
    // The list reads slim rows by cursor; the full job is read when a row opens.
    jobsRegistryControllerGetRunJobs: async () => ({
      data: jobs.value.map((job) => ({
        id: job.id,
        status: job.status,
        category: job.category,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        assetServiceId: job.assetServiceId ?? undefined,
        tool: job.tool ?? undefined,
        assetValue: (job.asset as { value?: string } | null)?.value || undefined,
        serviceValue: (job.assetService as { value?: string } | null)?.value || undefined,
        errorCount: (job.errorLogs as unknown[]).length,
      })),
      nextCursor: null,
    }),
    useJobsRegistryControllerGetRunJob: (_id: string, jobId: string) => ({
      data: jobs.value.find((job) => job.id === jobId),
      isLoading: false,
      isError: false,
    }),
    useJobsRegistryControllerGetJobHistoryDetail: () => ({ data: undefined }),
    useJobsRegistryControllerDeleteJob: () => ({ mutate: vi.fn() }),
    useJobsRegistryControllerCancelJob: () => ({ mutate: vi.fn() }),
    useJobsRegistryControllerCancelJobHistory: () => ({ mutate: vi.fn() }),
    useJobsRegistryControllerRetryJobHistory: () => ({ mutate: vi.fn() }),
    useRootControllerGetMetadata: () => ({ data: undefined }),
  };
});

// A fresh array per render: the memory history pushes its navigations into the one it is given.
const runPage = () => ({
  routePath: '/jobs/runs/$id',
  initialEntries: ['/jobs/runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
});

beforeEach(() => {
  jobs.value = [{
    id: '11111111-1111-4111-8111-111111111111',
    status: 'completed',
    category: 'ports_scanner',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:01:00Z',
    asset: { id: '22222222-2222-4222-8222-222222222222', value: 'scan-host.example.com' },
    assetServiceId: null,
    assetService: null,
    tool: null,
    errorLogs: [],
  }];
});

describe('Job run asset links', () => {
  it('opens the host inventory for a host job without a service', async () => {
    const { user, router } = renderWithProviders(<Runs />, runPage());
    await user.click(await screen.findByText('scan-host.example.com'));
    const hostLink = await screen.findByRole('link', { name: 'scan-host.example.com' });
    const destination = new URL(hostLink.getAttribute('href')!, 'https://console.example.com');
    expect(destination.pathname.replace(/\/$/, '')).toBe('/assets');
    expect(destination.searchParams.get('tab')).toBe('host');
    expect(destination.searchParams.get('q')).toBe('host:scan-host.example.com');

    await user.click(hostLink);
    await waitFor(() => {
      expect(router.state.location.pathname.replace(/\/$/, '')).toBe('/assets');
      expect(router.state.location.search).toMatchObject({ tab: 'host', q: 'host:scan-host.example.com' });
    });
  });

  it('quotes a host value that holds a space or a colon, so it stays one equality term', async () => {
    jobs.value[0].asset = { id: '22222222-2222-4222-8222-222222222222', value: 'weird host:8080' };
    const { user } = renderWithProviders(<Runs />, runPage());
    await user.click(await screen.findByText('weird host:8080'));
    const hostLink = await screen.findByRole('link', { name: 'weird host:8080' });
    const destination = new URL(hostLink.getAttribute('href')!, 'https://console.example.com');
    expect(destination.searchParams.get('q')).toBe('host:"weird host:8080"');
  });

  it('renders no link for an asset without a value instead of linking to an empty search', async () => {
    jobs.value[0].asset = { id: '22222222-2222-4222-8222-222222222222', value: '' };
    const { user } = renderWithProviders(<Runs />, runPage());
    await user.click(await screen.findByText(String(jobs.value[0].id)));
    const assetField = (await screen.findByText('Asset')).parentElement!;
    expect(within(assetField).queryByRole('link')).toBeNull();
    expect(within(assetField).getByText('—')).toBeInTheDocument();
  });

  it('keeps service links addressed by the service ID, distinct from the host ID', async () => {
    const serviceId = '33333333-3333-4333-8333-333333333333';
    jobs.value[0].assetServiceId = serviceId;
    jobs.value[0].assetService = { id: serviceId, value: 'https://scan-host.example.com' };
    const { user, router } = renderWithProviders(<Runs />, runPage());
    await user.click(await screen.findByText('https://scan-host.example.com'));
    const serviceLink = await screen.findByRole('link', { name: 'https://scan-host.example.com' });
    expect(serviceLink).toHaveAttribute('href', `/assets/services/${serviceId}`);
    await user.click(serviceLink);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/assets/services/${serviceId}`));
  });

  it('does not create asset links when the job has no host or service', async () => {
    jobs.value[0].asset = null;
    const { user } = renderWithProviders(<Runs />, runPage());
    await user.click(await screen.findByText(String(jobs.value[0].id)));
    const assetField = (await screen.findByText('Asset')).parentElement!;
    expect(within(assetField).getByText('—')).toBeInTheDocument();
    expect(within(assetField).queryByRole('link')).toBeNull();
    const serviceField = screen.getByText('Asset service').parentElement!;
    expect(within(serviceField).getByText('—')).toBeInTheDocument();
    expect(within(serviceField).queryByRole('link')).toBeNull();
  });
});
