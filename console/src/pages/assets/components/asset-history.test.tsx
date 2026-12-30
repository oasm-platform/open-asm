import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { TIMELINE_TONES } from '@/components/timeline/timeline';
import { formatDate } from '@/lib/date-locale';
import type { AssetHistoryEventDto } from '@/services/apis/gen/queries';
import { AssetHistory } from './asset-history';

const useHistory = vi.fn();
vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAssetsControllerGetAssetHistoryInfinite: (...args: unknown[]) => useHistory(...args),
}));

/** The URL: `navigate` writes it and `useSearch` re-renders with what it wrote. */
const url = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
  listeners: new Set<() => void>(),
}));
vi.mock('@tanstack/react-router', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    url.listeners.add(listener);
    return () => url.listeners.delete(listener);
  };
  return {
    useSearch: () => useSyncExternalStore(subscribe, () => url.search),
    useNavigate: () => url.navigate,
    Link: ({ children, params }: { children: ReactNode; params: { id: string } }) => <a href={`/${params.id}`}>{children}</a>,
  };
});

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
  return render(<AssetHistory assetId="host" />);
};

/** The query parameters of the last API call. */
const params = () => useHistory.mock.lastCall?.[1];
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const infoSwitch = () => screen.queryByRole('switch', { name: 'Show informational findings' });

const vulnerability = { id: 'v1', name: 'Log4Shell', severity: 'critical', cveIds: ['CVE-2021-44228'] } satisfies AssetHistoryEventDto['vulnerability'];

describe('AssetHistory', () => {
  beforeEach(() => {
    useHistory.mockReset();
    url.search = {};
    url.navigate.mockReset();
    url.navigate.mockImplementation(
      ({ search }: { search: (prev: Record<string, unknown>) => Record<string, unknown> }) => {
        url.search = search(url.search);
        url.listeners.forEach((listener) => listener());
      },
    );
  });

  it('groups the events by day', () => {
    show(event({ ports: [8443] }), event({}), event({ at: '2026-01-05T10:00:00.000Z' }));
    expect(screen.getAllByRole('heading', { level: 3 }).map((day) => day.textContent)).toEqual(['02 Jan 2026', '05 Jan 2026']);
    expect(screen.getByText('8443')).toBeInTheDocument();
  });

  it('says how long ago a day was', () => {
    const daysAgo = (n: number) => new Date(new Date().setDate(new Date().getDate() - n)).toISOString();
    show(event({ at: daysAgo(0) }), event({ at: daysAgo(1) }), event({ at: daysAgo(3) }));
    const notes = screen.getAllByRole('heading', { level: 3 }).map((day) => day.nextElementSibling!.textContent);
    expect(notes).toEqual(['today', 'yesterday', '3 days ago']);
  });

  it('draws the line between all markers, through the calendar of each day, not below the last one', () => {
    show(event({ ports: [1] }), event({ kind: 'ports_back' }), event({ at: '2026-01-05T10:00:00.000Z' }));
    const lines = screen
      .getAllByRole('list')
      .map((list) => [...list.children].map((row) => !!row.querySelector(':scope > .w-px')));
    expect(lines).toEqual([[true, true], [false]]);
    const headings = screen.getAllByRole('heading', { level: 3 });
    for (const { parentElement } of headings) {
      expect(parentElement!.querySelector(':scope > .w-px')).toBeInTheDocument();
      expect(parentElement!.querySelector('.lucide-calendar-days')).toBeInTheDocument();
    }
  });

  it('shows the time of day, and the full date on focus', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const at = '2026-01-02T10:00:00.000Z';
    show(event({ at }));
    const time = screen.getByText(formatDate(at, 'HH:mm'));
    expect(time).toHaveAttribute('datetime', at);
    fireEvent.focus(time);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(formatDate(at, 'dd MMM yyyy HH:mm'));
    vi.unstubAllGlobals();
  });

  it('shows the same event on several ports once', () => {
    show(
      event({ kind: 'website_down', category: 'website', ports: [443] }),
      event({ kind: 'website_down', category: 'website', ports: [80] }),
    );
    expect(screen.getAllByText('Website stopped answering')).toHaveLength(1);
    expect(screen.getByText('80')).toBeInTheDocument();
    expect(screen.getByText('443')).toBeInTheDocument();
  });

  it('shows what a website changed from and to', () => {
    show(
      event({
        kind: 'website_changed',
        category: 'website',
        changes: [
          { field: 'technology', from: 'Nginx 1.24', to: 'Nginx 1.26' },
          { field: 'technology', from: 'PHP', to: null },
          { field: 'status_code', from: '200', to: '301' },
        ],
      }),
    );
    expect(screen.getByText('Nginx 1.24')).toBeInTheDocument();
    expect(screen.getByText('Nginx 1.26')).toBeInTheDocument();
    expect(screen.getByText('PHP').closest('li')).toHaveTextContent('PHP(removed)');
    expect(screen.getByText('301')).toBeInTheDocument();
  });

  it.each<[AssetHistoryEventDto['kind'], string]>([
    ['website_found', 'TechnologyRedisVue'],
    ['website_changed', 'Technology+Redis+Vue'],
  ])('puts all technologies of %s on one line', (kind, text) => {
    show(
      event({
        kind,
        category: 'website',
        changes: [
          { field: 'title', from: null, to: 'Shop' },
          { field: 'technology', from: null, to: 'Redis' },
          { field: 'technology', from: null, to: 'Vue' },
        ],
      }),
    );
    const labels = screen.getAllByText('Technology');
    expect(labels).toHaveLength(1);
    expect(labels[0].closest('li')).toHaveTextContent(text);
  });

  it('draws a technology with its logo and website, like the lists of Assets', () => {
    const technology = { name: 'Nginx', iconUrl: '/nginx.svg', website: 'https://nginx.org' };
    show(
      event({
        kind: 'website_changed',
        category: 'website',
        changes: [{ field: 'technology', from: 'Nginx 1.24', to: 'Nginx 1.26', technology }],
      }),
    );
    const pill = screen.getByText('Nginx 1.26');
    expect(pill).toHaveAttribute('href', technology.website);
    expect(within(pill).getByRole('img')).toHaveAttribute('src', technology.iconUrl);
  });

  it('shows each address, the end of a certificate and the status of an issue as a badge', () => {
    show(
      event({ kind: 'ip_changed', category: 'ip', changes: [{ field: 'ip', from: '192.0.2.1', to: '192.0.2.8, 192.0.2.9' }] }),
      event({ kind: 'certificate_changed', category: 'certificate', changes: [{ field: 'valid_until', from: null, to: '2030-03-01' }] }),
      event({ kind: 'issue_status_changed', category: 'issue', changes: [{ field: 'status', from: 'open', to: 'resolved' }] }),
    );
    for (const text of ['192.0.2.1', '192.0.2.8', '192.0.2.9', '01 Mar, 2030', 'Open', 'Resolved']) {
      expect(screen.getByText(text)).toHaveAttribute('data-slot', 'badge');
    }
  });

  it.each<[AssetHistoryEventDto['goneReason'], keyof typeof TIMELINE_TONES, RegExp | null]>([
    ['host_answered', 'green', /probably patched/],
    ['port_closed', 'amber', /port was closed/],
    ['no_answer', 'amber', /may not be patched/],
    ['unknown', 'muted', /not known whether the host answered/],
    [null, 'muted', null],
  ])('says what a finding that is gone means when: %s', (goneReason, tone, text) => {
    show(event({ kind: 'vulnerability_gone', category: 'vulnerability', vulnerability, goneReason }));
    expect(screen.getByRole('link', { name: 'Log4Shell' })).toHaveAttribute('href', '/v1');
    expect(screen.getByText('CVE-2021-44228')).toBeInTheDocument();
    if (text) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByRole('listitem').firstElementChild).toHaveClass(...TIMELINE_TONES[tone].split(' '));
  });

  it('loads more from the cursor of the last page', () => {
    const fetchNextPage = vi.fn();
    useHistory.mockReturnValue({ data: { pages: [{ data: [event({})] }] }, hasNextPage: true, fetchNextPage });
    render(<AssetHistory assetId="host" />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    click('Load more');
    expect(fetchNextPage).toHaveBeenCalled();
    const { getNextPageParam } = useHistory.mock.calls[0][2].query;
    expect(getNextPageParam({ data: [], nextCursor: 'abc' })).toBe('abc');
    expect(getNextPageParam({ data: [], nextCursor: null })).toBeUndefined();
  });

  it('keeps the events and offers a retry when loading more fails', () => {
    const fetchNextPage = vi.fn();
    useHistory.mockReturnValue({
      data: { pages: [{ data: [event({ ports: [8443] })] }] },
      isError: true,
      isFetchNextPageError: true,
      hasNextPage: true,
      fetchNextPage,
    });
    render(<AssetHistory assetId="host" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load more changes.');
    expect(screen.getByText('8443')).toBeInTheDocument();
    click('Retry');
    expect(fetchNextPage).toHaveBeenCalled();
  });

  it('asks the API for the picked category and keeps it in the URL', () => {
    url.search = { host: 'shop.example.com', tab: 'history' };
    show();
    expect(screen.getByText('Nothing recorded yet.')).toBeInTheDocument();
    click('Vulnerabilities');
    expect(params()).toMatchObject({ category: 'vulnerability' });
    expect(url.search).toEqual({ host: 'shop.example.com', tab: 'history', category: 'vulnerability' });
    expect(url.navigate.mock.lastCall?.[0]).toMatchObject({ to: '.', replace: true });
    expect(screen.getByText('No changes of this kind.')).toBeInTheDocument();
    click('All');
    expect(url.search).toStrictEqual({ host: 'shop.example.com', tab: 'history' });
  });

  it('keeps the info switch in the URL', () => {
    show();
    fireEvent.click(infoSwitch()!);
    expect(url.search).toStrictEqual({ info: true });
    expect(params()).toMatchObject({ includeInfo: true });
    fireEvent.click(infoSwitch()!);
    expect(url.search).toStrictEqual({});
    expect(params().includeInfo).toBeUndefined();
  });

  it.each([true, 'true'])('reads the filter and the switch from the URL (info: %s)', (info) => {
    url.search = { category: 'vulnerability', info };
    show();
    expect(params()).toMatchObject({ category: 'vulnerability', includeInfo: true });
    expect(screen.getByRole('button', { name: 'Vulnerabilities' })).toHaveAttribute('aria-pressed', 'true');
    expect(infoSwitch()).toBeChecked();
  });

  it('ignores values of the URL it does not know', () => {
    url.search = { category: 'nope', info: 'yes' };
    show();
    expect(params().category).toBeUndefined();
    expect(params().includeInfo).toBeUndefined();
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('has no info switch where it changes nothing', () => {
    url.search = { category: 'port', info: true };
    show();
    expect(infoSwitch()).not.toBeInTheDocument();
    expect(params().includeInfo).toBeUndefined();
    expect(screen.queryByText('Informational findings are hidden.')).not.toBeInTheDocument();
  });

  it.each([{}, { category: 'vulnerability' }])('says that informational findings are hidden: %o', (search) => {
    url.search = search;
    show();
    expect(screen.getByText('Informational findings are hidden.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show all changes' })).not.toBeInTheDocument();
    click('Show informational findings');
    expect(params()).toMatchObject({ includeInfo: true });
    expect(screen.queryByText('Informational findings are hidden.')).not.toBeInTheDocument();
  });

  it.each([{ category: 'port' }, { category: 'vulnerability', info: true }])(
    'offers all changes when the filter leaves nothing: %o',
    (search) => {
      url.search = search;
      show();
      click('Show all changes');
      expect(params().category).toBeUndefined();
      expect(screen.getByText('Nothing recorded yet.')).toBeInTheDocument();
    },
  );
});
