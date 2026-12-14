import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import RecentAssets from '@/pages/dashboard/components/recent-assets';
import TopTechnologies from '@/pages/dashboard/components/top-technologies';
import NeedsAttention from '@/pages/dashboard/components/needs-attention';
import TlsStatistics from '@/pages/dashboard/components/tls-statistics';
import { InsightLevel, WorkspaceInsightKind } from '@/services/apis/gen/queries';

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceState: () => ({ state: { selectedWorkspaceId: 'ws-1' } }),
}));

const insight = (kind: WorkspaceInsightKind, over: Record<string, unknown> = {}) => ({ kind, level: InsightLevel.warning, count: 3, ...over });
const data = vi.hoisted(() => ({ insights: [] as Record<string, unknown>[] }));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/apis/gen/queries')>();
  return {
    ...actual,
    useAssetsControllerGetHostAssets: () => ({
      isLoading: false,
      error: null,
      data: { data: [{ id: 'h-1', host: 'api.example.com', createdAt: '2026-01-01T00:00:00Z', isNew: false }] },
    }),
    useStatisticControllerGetTopTechnologies: () => ({
      isLoading: false,
      error: null,
      data: { technologies: [{ name: 'Microsoft ASP.NET', count: 4, iconUrl: null }] },
    }),
    useStatisticControllerGetAttention: () => ({ isLoading: false, error: null, data: { insights: data.insights } }),
    useStatisticControllerGetTlsStatistics: () => ({
      isLoading: false,
      error: null,
      data: { alreadyExpired: 1, expireInAMonth: 2, expireIn3Months: 3, wontExpireAnytimeSoon: 4, newCertificatesDiscovered: 0 },
    }),
  };
});

beforeEach(() => {
  // Only the clock: user-event and the router keep their timers.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 0, 31, 12));
});
afterEach(() => vi.useRealTimers());

describe('Dashboard card links', () => {
  it('a recent host opens exactly that host, not a substring search limited to one row', async () => {
    const { user, router } = renderWithProviders(<RecentAssets />);
    await user.click(await screen.findByRole('button', { name: /api\.example\.com/ }));
    await waitFor(() => expect(router.state.location.search).toEqual({ tab: 'host', page: 1, q: 'host:api.example.com' }));
  });

  it('a top technology opens exactly that technology', async () => {
    const { user, router } = renderWithProviders(<TopTechnologies />);
    await user.click(await screen.findByRole('button', { name: /Microsoft ASP\.NET/ }));
    await waitFor(() => expect(router.state.location.search).toEqual({ tab: 'technology', page: 1, q: 'tech:"Microsoft ASP.NET"' }));
  });

  it.each([
    [WorkspaceInsightKind.critical_open, { q: 'status:open severity:critical' }],
    [WorkspaceInsightKind.sla_overdue, { q: 'status:open is:overdue' }],
    [WorkspaceInsightKind.pending_review, { q: 'status:pending_review' }],
  ])('the %s insight opens the vulnerabilities list on its query', async (kind, search) => {
    data.insights = [insight(kind)];
    const { user, router } = renderWithProviders(<NeedsAttention />);
    await user.click(await screen.findByRole('button', { name: 'Review' }));
    await waitFor(() => expect(router.state.location.search).toEqual(search));
    expect(router.state.location.pathname.replace(/\/$/, '')).toBe('/vulnerabilities');
  });

  it('the expiring-certificates insight ends its window `days` days from today and keeps the expired ones in', async () => {
    data.insights = [insight(WorkspaceInsightKind.tls_expiring, { days: 30 })];
    const { user, router } = renderWithProviders(<NeedsAttention />);
    await user.click(await screen.findByRole('button', { name: /TLS|certificate/i }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ tab: 'tls', page: 1, sortBy: 'not_after', sortOrder: 'ASC', expiresTo: '2026-03-02' }),
    );
  });

  it('falls back to 30 days when the insight carries none', async () => {
    data.insights = [insight(WorkspaceInsightKind.tls_expiring)];
    const { user, router } = renderWithProviders(<NeedsAttention />);
    await user.click(await screen.findByRole('button', { name: /TLS|certificate/i }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ tab: 'tls', expiresTo: '2026-03-02' }));
  });

  it('the TLS buckets open non-overlapping windows, month-safe on 31 January', async () => {
    const { user, router } = renderWithProviders(<TlsStatistics />);
    const open = async (label: RegExp, expected: Record<string, unknown>) => {
      await user.click(await screen.findByRole('button', { name: label }));
      await waitFor(() => expect(router.state.location.search).toEqual({ tab: 'tls', page: 1, sortBy: 'not_after', sortOrder: 'ASC', ...expected }));
    };
    await open(/Expired$/, { expiresTo: '2026-01-30' });
    await open(/within a month/, { expiresFrom: '2026-01-31', expiresTo: '2026-02-27' });
    await open(/1–3 months/, { expiresFrom: '2026-02-28', expiresTo: '2026-04-29' });
    await open(/Valid for 3\+ months/, { expiresFrom: '2026-04-30' });
  });
});
