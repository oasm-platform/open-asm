import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import type { WorkspaceBan } from '@/hooks/use-workspace-ban';
import { BanLock } from './ban-lock';

let ban: WorkspaceBan;
vi.mock('@/hooks/use-workspace-ban', () => ({ useWorkspaceBan: () => ban }));

describe('BanLock', () => {
  beforeEach(() => {
    ban = { isBanned: false, reason: null, expiresAt: null, workspaceId: 'ws-1' };
  });

  it('leaves the control alone when the workspace is not banned', async () => {
    const onClick = vi.fn();
    render(
      <BanLock>
        <Button onClick={onClick}>Run</Button>
      </BanLock>,
    );

    const button = screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByTestId('ban-lock')).toBeNull();
    await userEvent.setup().click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('disables the control of a banned workspace and wraps it for the tooltip', async () => {
    ban = { isBanned: true, reason: 'abuse', expiresAt: null, workspaceId: 'ws-1' };
    const onClick = vi.fn();
    render(
      <BanLock>
        <Button onClick={onClick}>Run</Button>
      </BanLock>,
    );

    const button = screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('ban-lock').contains(button)).toBe(true);
    await userEvent.setup().click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('keeps a control that is disabled for another reason disabled', () => {
    render(
      <BanLock>
        <Button disabled>Run</Button>
      </BanLock>,
    );

    expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('passes props it is given on to the control (a dialog trigger clones its child)', async () => {
    const onClick = vi.fn();
    const Passed = BanLock as unknown as (props: Record<string, unknown>) => React.ReactElement;
    render(
      <Passed onClick={onClick}>
        <Button>Run</Button>
      </Passed>,
    );

    await userEvent.setup().click(screen.getByRole('button', { name: 'Run' }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
