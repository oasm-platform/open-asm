import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationResponseDto } from '@/services/apis/gen/queries';
import { NotificationList } from './notification-list';

const h = vi.hoisted(() => ({
  useInfinite: vi.fn(),
  fetchNextPage: vi.fn(),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  useNotificationsControllerGetNotificationsInfinite: h.useInfinite,
}));

vi.mock('./notification-item', () => ({
  NotificationItem: ({ notification }: { notification: NotificationResponseDto }) => (
    <div>{notification.message}</div>
  ),
}));

// jsdom has no IntersectionObserver; this one lets a test scroll the list's
// end into view on demand.
let observers: { callback: IntersectionObserverCallback; target?: Element }[] = [];
class FakeIntersectionObserver {
  private entry: (typeof observers)[number];
  constructor(callback: IntersectionObserverCallback) {
    this.entry = { callback };
    observers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.target = target;
  }
  disconnect() {
    observers = observers.filter((o) => o !== this.entry);
  }
}

const scrollToEnd = () =>
  act(() => {
    for (const { callback, target } of observers) {
      callback(
        [{ isIntersecting: true, target } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
  });

const page = (count: number) => ({
  data: Array.from({ length: count }, (_, i) => ({
    id: `n-${i}`,
    status: 'unread',
    type: 'ASSET_NEW_DETECT',
    icon: '/static/images/notifications/asset_new_detect.svg',
    createdAt: '2026-10-28T10:00:00.000Z',
    message: `Notification ${i}`,
    url: '/',
  })),
});

const listState = (overrides: Record<string, unknown> = {}) => ({
  data: { pages: [page(20)] },
  fetchNextPage: h.fetchNextPage,
  hasNextPage: true,
  isFetchingNextPage: false,
  isLoading: false,
  ...overrides,
});

describe('NotificationList', () => {
  beforeEach(() => {
    observers = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    h.fetchNextPage.mockClear();
    h.useInfinite.mockReturnValue(listState());
  });

  afterEach(() => vi.unstubAllGlobals());

  it('requests 20 notifications per page', () => {
    render(<NotificationList />);
    expect(h.useInfinite).toHaveBeenCalledWith({ limit: 20 }, expect.anything());
  });

  it('asks the API for unread ones only, and starts fresh each time', () => {
    render(<NotificationList unreadOnly />);
    expect(h.useInfinite).toHaveBeenCalledWith(
      { limit: 20, unread: true },
      expect.objectContaining({ query: expect.objectContaining({ gcTime: 0 }) }),
    );
  });

  it('drops an item from the unread list once it is read, but not from the full one', () => {
    const loaded = page(2);
    loaded.data[0].status = 'read';
    h.useInfinite.mockReturnValue(listState({ data: { pages: [loaded] } }));

    const { rerender } = render(<NotificationList unreadOnly />);
    expect(screen.queryByText('Notification 0')).not.toBeInTheDocument();
    expect(screen.getByText('Notification 1')).toBeInTheDocument();

    rerender(<NotificationList />);
    expect(screen.getByText('Notification 0')).toBeInTheDocument();
  });

  it('keeps loading when every loaded item was read and more pages remain', () => {
    const loaded = page(1);
    loaded.data[0].status = 'read';
    h.useInfinite.mockReturnValue(listState({ data: { pages: [loaded] } }));
    render(<NotificationList unreadOnly />);
    expect(screen.queryByText('No unread notifications')).not.toBeInTheDocument();

    scrollToEnd();
    expect(h.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('says so when nothing is unread', () => {
    h.useInfinite.mockReturnValue(
      listState({ data: { pages: [page(0)] }, hasNextPage: false }),
    );
    render(<NotificationList unreadOnly />);
    expect(screen.getByText('No unread notifications')).toBeInTheDocument();
  });

  it('pages by the cursor the previous page returned', () => {
    render(<NotificationList />);
    const { query } = h.useInfinite.mock.calls[0][1];

    expect(query.initialPageParam).toBeUndefined();
    expect(query.getNextPageParam({ data: [], nextCursor: 'abc' })).toBe('abc');
    expect(query.getNextPageParam({ data: [], nextCursor: null })).toBeUndefined();
  });

  it('loads the next page when the end of the list scrolls into view', () => {
    render(<NotificationList />);
    expect(h.fetchNextPage).not.toHaveBeenCalled();

    scrollToEnd();
    expect(h.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('has no load-more button', () => {
    render(<NotificationList />);
    expect(screen.queryByRole('button', { name: /load more/i })).toBeNull();
  });

  it('does not refetch every loaded page when the tab regains focus', () => {
    render(<NotificationList />);
    expect(h.useInfinite.mock.calls[0][1].query.refetchOnWindowFocus).toBe(false);
  });

  it('stops once the last page is loaded', () => {
    h.useInfinite.mockReturnValue(listState({ hasNextPage: false }));
    render(<NotificationList />);

    scrollToEnd();
    expect(h.fetchNextPage).not.toHaveBeenCalled();
  });

  it('does not request a page while the previous one is still loading', () => {
    h.useInfinite.mockReturnValue(listState({ isFetchingNextPage: true }));
    render(<NotificationList />);

    scrollToEnd();
    expect(h.fetchNextPage).not.toHaveBeenCalled();
  });
});
