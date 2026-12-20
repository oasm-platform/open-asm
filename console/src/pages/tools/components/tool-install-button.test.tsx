import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tool } from '@/services/apis/gen/queries';
import ToolInstallButton from './tool-install-button';

const mutationMocks = vi.hoisted(() => ({
  install: vi.fn(),
  uninstall: vi.fn(),
  schema: { current: undefined as unknown },
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/apis/gen/queries')>();

  return {
    ...actual,
    useToolsControllerInstallTool: () => ({
      mutate: mutationMocks.install,
      isPending: false,
    }),
    useToolsControllerGetToolSchema: () => ({
      data: mutationMocks.schema.current,
    }),
    useToolsControllerUninstallTool: () => ({
      mutate: mutationMocks.uninstall,
      isPending: false,
    }),
  };
});

// Both confirm dialogs render the trigger plus a button that fires onConfirm.
const confirmMock = vi.hoisted(
  () =>
    ({ onConfirm, trigger }: { onConfirm: () => void; trigger: ReactNode }) => (
      <div>
        {trigger}
        <button type="button" onClick={onConfirm}>
          Confirm action
        </button>
      </div>
    ),
);

vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: confirmMock,
}));

vi.mock('@/components/tools/tool-install-confirm-dialog', () => ({
  ToolInstallConfirmDialog: confirmMock,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const tool = (isInstalled: boolean) =>
  ({
    id: 'tool-1',
    name: 'Nuclei',
    type: 'connector',
    isInstalled,
  }) as unknown as Tool;

describe('ToolInstallButton request body contract', () => {
  beforeEach(() => {
    mutationMocks.install.mockReset();
    mutationMocks.uninstall.mockReset();
    mutationMocks.schema.current = undefined;
  });

  it('omits the workspace id from the install request body', async () => {
    const user = userEvent.setup();
    render(<ToolInstallButton tool={tool(false)} workspaceId="workspace-1" />);

    // Install is confirm-gated: clicking the trigger alone must not install.
    await user.click(screen.getByRole('button', { name: 'Install' }));
    expect(mutationMocks.install).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Confirm action' }));

    expect(mutationMocks.install).toHaveBeenCalledWith(
      { data: { toolId: 'tool-1' } },
      expect.any(Object),
    );
  });

  it('omits the workspace id from the uninstall request body', async () => {
    const user = userEvent.setup();
    render(<ToolInstallButton tool={tool(true)} workspaceId="workspace-1" />);

    await user.click(screen.getByRole('button', { name: 'Confirm action' }));

    expect(mutationMocks.uninstall).toHaveBeenCalledWith(
      { data: { toolId: 'tool-1' } },
      expect.any(Object),
    );
  });
});

describe('ToolInstallButton preinstalled connectors', () => {
  const preinstalled = (name = 'naabu') =>
    ({
      id: 'tool-2',
      name,
      type: 'connector',
      isInstalled: true,
      preinstalled: true,
    }) as unknown as Tool;

  beforeEach(() => {
    mutationMocks.schema.current = undefined;
  });

  it('shows Config alone, with no uninstall menu, when it has a config schema', async () => {
    mutationMocks.schema.current = { schema: { type: 'object' }, source: 'configSchema' };
    const onConfigure = vi.fn();
    const user = userEvent.setup();
    render(
      <ToolInstallButton
        tool={preinstalled()}
        workspaceId="workspace-1"
        onConfigure={onConfigure}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Config' }));

    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Built-in' })).toBeNull();
  });

  it('shows the locked Built-in button when it has no config schema', () => {
    mutationMocks.schema.current = { schema: null, source: null };
    render(
      <ToolInstallButton
        tool={preinstalled('subfinder')}
        workspaceId="workspace-1"
        onConfigure={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Built-in' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Config' })).toBeNull();
  });
});
