import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getNotificationSettingsControllerGetNotificationSettingsQueryKey,
  type NotificationResponseDto,
  NotificationResponseDtoStatus,
} from '@/services/apis/gen/queries';
import { setGlobalWorkspaceId } from '@/utils/workspaceState';
import { NotificationItem } from './notification-item';

const h = vi.hoisted(() => ({
  markAsRead: vi.fn(),
  markAsUnread: vi.fn(),
  updateSetting: vi.fn(),
  toast: vi.fn(),
  inApp: true,
}));

vi.mock('sonner', () => ({ toast: { success: h.toast } }));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  useNotificationsControllerMarkAsRead: () => ({ mutate: h.markAsRead }),
  useNotificationsControllerMarkAsUnread: () => ({ mutate: h.markAsUnread }),
  useNotificationsControllerDeleteNotification: () => ({ mutate: vi.fn() }),
  useNotificationSettingsControllerGetNotificationSettings: () => ({
    isPending: false,
    data: { data: [{ type: 'ASSET_NEW_DETECT', inApp: h.inApp, integrations: [] }] },
  }),
  // Settles at once, like the real hook does with its hook-level callback
  useNotificationSettingsControllerUpdateNotificationSetting: ({
    mutation,
  }: {
    mutation: { onSuccess: (result: unknown, variables: unknown) => void };
  }) => ({
    mutate: (variables: unknown) => {
      h.updateSetting(variables);
      mutation.onSuccess({}, variables);
    },
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({
    children,
    onClick,
    className,
  }: {
    children: ReactNode;
    onClick?: () => void;
    className?: string;
  }) => (
    <a href="#" onClick={onClick} className={className}>
      {children}
    </a>
  ),
}));

const notification = (
  status: NotificationResponseDtoStatus,
): NotificationResponseDto => ({
  id: 'n-1',
  status,
  type: 'ASSET_NEW_DETECT',
  icon: '/static/images/notifications/asset_new_detect.svg',
  createdAt: '2026-10-28T10:00:00.000Z',
  message: 'New assets discovered for scanme.sh: 1 host',
  url: '/targets/t-1/inventory?isNew=true',
});

function renderItem(
  status: NotificationResponseDtoStatus,
  queryClient = new QueryClient(),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <NotificationItem notification={notification(status)} />
    </QueryClientProvider>,
  );
}

const unreadDot = (container: HTMLElement) =>
  container.querySelector('.rounded-full.bg-primary');

describe('NotificationItem', () => {
  beforeEach(() => {
    h.markAsRead.mockClear();
    h.markAsUnread.mockClear();
    h.updateSetting.mockReset();
    h.toast.mockClear();
    h.inApp = true;
    setGlobalWorkspaceId('ws-1');
  });

  const openMenu = async (container: HTMLElement) => {
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('menu trigger not rendered');
    await userEvent.click(trigger);
  };

  it('turns off the type in-app and offers an undo', async () => {
    const { container } = renderItem(NotificationResponseDtoStatus.read);
    await openMenu(container);
    await userEvent.click(screen.getByText('Turn off this type'));

    expect(h.updateSetting).toHaveBeenCalledWith({
      data: { type: 'ASSET_NEW_DETECT', enabled: false },
    });
    const [message, { action }] = h.toast.mock.calls[0];
    expect(message).toContain('New assets');
    action.onClick();
    expect(h.updateSetting).toHaveBeenLastCalledWith({
      data: { type: 'ASSET_NEW_DETECT', enabled: true },
    });
  });

  it('remembers the new state for the next time the menu opens', async () => {
    const queryClient = new QueryClient();
    const queryKey = getNotificationSettingsControllerGetNotificationSettingsQueryKey();
    const other = { type: 'NEW_URL_FOUND', icon: '', inApp: true, integrations: [] };
    queryClient.setQueryData(queryKey, {
      data: [{ ...other, type: 'ASSET_NEW_DETECT' }, other],
    });
    const { container } = renderItem(NotificationResponseDtoStatus.read, queryClient);
    await openMenu(container);
    await userEvent.click(screen.getByText('Turn off this type'));

    expect(queryClient.getQueryData(queryKey)).toEqual({
      data: [{ ...other, type: 'ASSET_NEW_DETECT', inApp: false }, other],
    });
  });

  it('offers to turn on a type that is already off', async () => {
    h.inApp = false;
    const { container } = renderItem(NotificationResponseDtoStatus.read);
    await openMenu(container);
    await userEvent.click(screen.getByText('Turn on this type'));

    expect(h.updateSetting).toHaveBeenCalledWith({
      data: { type: 'ASSET_NEW_DETECT', enabled: true },
    });
  });

  it('offers no turn-off without a workspace', async () => {
    setGlobalWorkspaceId(null);
    const { container } = renderItem(NotificationResponseDtoStatus.read);
    await openMenu(container);
    expect(screen.getByText('Mark as unread')).toBeInTheDocument();
    expect(screen.queryByText('Turn off this type')).not.toBeInTheDocument();
  });

  // A notification pushed in realtime is still `sent` when the list fetches
  // it: opening the bell races the request that flips it to `unread`.
  it.each([NotificationResponseDtoStatus.sent, NotificationResponseDtoStatus.unread])(
    'marks a %s notification as unread',
    (status) => {
      const { container } = renderItem(status);
      expect(unreadDot(container)).not.toBeNull();
    },
  );

  it('shows no unread dot once read', () => {
    const { container } = renderItem(NotificationResponseDtoStatus.read);
    expect(unreadDot(container)).toBeNull();
  });

  it.each([NotificationResponseDtoStatus.sent, NotificationResponseDtoStatus.unread])(
    'marks a %s notification read on click',
    async (status) => {
      renderItem(status);
      await userEvent.click(screen.getByText(/New assets discovered/));
      expect(h.markAsRead).toHaveBeenCalledWith({ id: 'n-1' });
    },
  );

  it('does not re-mark a read notification', async () => {
    renderItem(NotificationResponseDtoStatus.read);
    await userEvent.click(screen.getByText(/New assets discovered/));
    expect(h.markAsRead).not.toHaveBeenCalled();
  });

  it('offers to mark an unread notification as read from its menu', async () => {
    const { container } = renderItem(NotificationResponseDtoStatus.unread);
    await openMenu(container);
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Mark as read' }),
    );
    expect(h.markAsRead).toHaveBeenCalledWith({ id: 'n-1' });
    expect(h.markAsUnread).not.toHaveBeenCalled();
  });

  it('offers to mark a read notification as unread from its menu', async () => {
    const { container } = renderItem(NotificationResponseDtoStatus.read);
    await openMenu(container);
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Mark as unread' }),
    );
    expect(h.markAsUnread).toHaveBeenCalledWith({ id: 'n-1' });
    expect(h.markAsRead).not.toHaveBeenCalled();
  });
});
