import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { AssetHistoryEventDto } from '@/services/apis/gen/queries';
import { AssetHistory } from './asset-history';

const useHistory = vi.fn();
vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAssetsControllerGetAssetHistoryInfinite: (...args: unknown[]) => useHistory(...args),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children, params }: { children: ReactNode; params: { id: string } }) => <a href={`/${params.id}`}>{children}</a>,
}));

const event = (extra: Partial<AssetHistoryEventDto>): AssetHistoryEventDto => ({
  id: Math.random().toString(),
  kind: 'port_opened',
  category: 'port',
  at: '2026-01-02T10:00:00.000Z',
  ports: [],
  changes: [],
  vulnerability: null,
  issue: null,
  goneReason: null,
  ...extra,
});

const show = (...data: AssetHistoryEventDto[]) => {
  useHistory.mockReturnValue({ data: { pages: [{ data }] }, isLoading: false, isError: false });
  render(<AssetHistory assetId="host" />);
};

const vulnerability = { id: 'v1', name: 'Log4Shell', severity: 'critical', cveIds: ['CVE-2021-44228'] } satisfies AssetHistoryEventDto['vulnerability'];

describe('AssetHistory', () => {
  beforeEach(() => useHistory.mockReset());

  it('groups the events by day', () => {
    show(event({ ports: [8443] }), event({}), event({ at: '2026-01-05T10:00:00.000Z' }));
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(2);
    expect(screen.getByText('8443')).toBeInTheDocument();
  });

  it('shows what a website changed from and to', () => {
    show(
      event({
        kind: 'website_changed',
        category: 'website',
        changes: [
          { field: 'technology', from: 'Nginx 1.24', to: 'Nginx 1.26' },
          { field: 'technology', from: 'PHP', to: null },
        ],
      }),
    );
    expect(screen.getByText('Nginx 1.24')).toBeInTheDocument();
    expect(screen.getByText('Nginx 1.26')).toBeInTheDocument();
    expect(screen.getByText('(removed)')).toBeInTheDocument();
  });

  it.each<[AssetHistoryEventDto['goneReason'], RegExp]>([
    ['host_answered', /probably patched/],
    ['port_closed', /port was closed/],
    ['no_answer', /may not be patched/],
    ['unknown', /not known whether the host answered/],
  ])('says what a finding that is gone means when: %s', (goneReason, text) => {
    show(event({ kind: 'vulnerability_gone', category: 'vulnerability', vulnerability, goneReason }));
    expect(screen.getByRole('link', { name: 'Log4Shell' })).toHaveAttribute('href', '/v1');
    expect(screen.getByText('CVE-2021-44228')).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('loads more from the cursor of the last page', () => {
    const fetchNextPage = vi.fn();
    useHistory.mockReturnValue({ data: { pages: [{ data: [event({})] }] }, hasNextPage: true, fetchNextPage });
    render(<AssetHistory assetId="host" />);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(fetchNextPage).toHaveBeenCalled();
    const { getNextPageParam } = useHistory.mock.calls[0][2].query;
    expect(getNextPageParam({ data: [], nextCursor: 'abc' })).toBe('abc');
    expect(getNextPageParam({ data: [], nextCursor: null })).toBeUndefined();
  });

  it('asks the API for the picked category', () => {
    show();
    expect(screen.getByText('Nothing recorded yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Vulnerabilities' }));
    expect(useHistory.mock.lastCall?.[1]).toMatchObject({ category: 'vulnerability' });
    expect(screen.getByText('No changes of this kind.')).toBeInTheDocument();
  });
});
