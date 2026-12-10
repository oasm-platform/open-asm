import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceBan } from '@/hooks/use-workspace-ban';
import { WorkspaceBanBanner } from './workspace-ban-banner';

let ban: WorkspaceBan;
vi.mock('@/hooks/use-workspace-ban', () => ({ useWorkspaceBan: () => ban }));

describe('WorkspaceBanBanner', () => {
  beforeEach(() => {
    ban = { isBanned: false, reason: null, expiresAt: null, workspaceId: 'ws-1' };
  });

  it('renders nothing for a workspace that is not banned', () => {
    render(<WorkspaceBanBanner />);

    expect(screen.queryByTestId('workspace-ban-banner')).toBeNull();
  });

  it('says the workspace is banned, why, what it means, and gives a reference', () => {
    ban = { isBanned: true, reason: 'Suspected fraud', expiresAt: null, workspaceId: 'ws-1' };

    render(<WorkspaceBanBanner />);

    const banner = screen.getByTestId('workspace-ban-banner');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('This workspace is banned');
    expect(banner.textContent).toContain('Reason: Suspected fraud');
    expect(banner.textContent).toContain('The ban has no end date.');
    expect(banner.textContent).toContain('Workflows do not run');
    expect(banner.textContent).toContain('Reference: ws-1');
  });

  it('shows when a timed ban ends', () => {
    ban = { isBanned: true, reason: 'abuse', expiresAt: '2999-01-01', workspaceId: 'ws-1' };

    render(<WorkspaceBanBanner />);

    const text = screen.getByTestId('workspace-ban-banner').textContent ?? '';
    expect(text).toMatch(/The ban ends .*2999/);
    expect(text).not.toContain('no end date');
  });

  it('leaves out the reason line when there is none', () => {
    ban = { isBanned: true, reason: null, expiresAt: null, workspaceId: 'ws-1' };

    render(<WorkspaceBanBanner />);

    expect(screen.getByTestId('workspace-ban-banner').textContent).not.toContain('Reason:');
  });
});
