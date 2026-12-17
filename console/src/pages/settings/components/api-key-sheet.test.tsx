import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, within } from '@/test/utils';
import type { ApiKeyDto, CreateApiKeyResponseDto } from '@/services/apis/gen/queries';
import { ApiKeySheet } from './api-key-sheet';

// jsdom has no ResizeObserver; the radix checkbox measures itself with one.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const mutate = vi.fn();
const update = vi.fn();
const DAY = 86_400_000;
let mutationOptions:
  | { mutation?: { gcTime?: number; onSuccess?: (created: CreateApiKeyResponseDto) => void } }
  | undefined;

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useApiKeysControllerGrantableScopes: () => ({
    data: {
      scopes: ['asset.read', 'asset.write', 'target.read', 'vulnerability.read'],
      descriptions: {
        'asset.read': 'View assets',
        'asset.write': 'Manage assets',
        'target.read': 'View scan targets',
      },
      presets: {
        read: ['asset.read', 'target.read', 'vulnerability.read'],
        write: ['asset.write', 'target.read', 'vulnerability.read'],
      },
    },
    isLoading: false,
    isError: false,
  }),
  useApiKeysControllerUpdate: () => ({ mutate: update, isPending: false }),
  useApiKeysControllerCreate: (options: typeof mutationOptions) => {
    mutationOptions = options;
    return { mutate, reset: vi.fn(), isPending: false };
  },
}));

async function renderSheet(editing?: ApiKeyDto) {
  const onCreated = vi.fn();
  const onOpenChange = vi.fn();
  const result = renderWithProviders(
    <ApiKeySheet onCreated={onCreated} onOpenChange={onOpenChange} editing={editing} />,
  );
  await screen.findByRole('dialog');
  return { ...result, onCreated, onOpenChange };
}

function submittedData() {
  expect(mutate).toHaveBeenCalledTimes(1);
  return mutate.mock.calls[0][0].data as {
    name: string;
    preset?: string;
    scopes?: string[];
    expiresAt?: string;
  };
}

describe('ApiKeySheet', () => {
  beforeEach(() => {
    mutate.mockReset();
    update.mockReset();
    mutationOptions = undefined;
  });

  it('keeps the plaintext token out of the mutation cache', async () => {
    await renderSheet();
    expect(mutationOptions?.mutation?.gcTime).toBe(0);
  });

  it('warns that a key is limited to 1 request per second', async () => {
    await renderSheet();
    expect(screen.getByText(/limited to 1 request per second/)).toBeInTheDocument();
  });

  it('cannot be submitted without a name', async () => {
    await renderSheet();
    expect(screen.getByRole('button', { name: 'Create key' })).toBeDisabled();
  });

  it('submits the read preset with a 90 day expiry by default and no scopes', async () => {
    const { user } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), '  CI scanner  ');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    const data = submittedData();
    expect(data.name).toBe('CI scanner');
    expect(data.preset).toBe('read');
    expect(data).not.toHaveProperty('scopes');
    const days = (Date.parse(data.expiresAt as string) - Date.now()) / DAY;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThanOrEqual(90);
  });

  it('shows what Read only grants as locked selects set to Read', async () => {
    await renderSheet();
    const rows = within(screen.getByTestId('api-key-preset-scopes'));

    for (const resource of ['Asset', 'Target', 'Vulnerability']) {
      const select = rows.getByRole('combobox', { name: resource });
      expect(select).toBeDisabled();
      expect(within(select).getByText('Read')).toBeInTheDocument();
    }
    expect(rows.queryByTestId('scope-granted-Asset')).not.toBeInTheDocument();
  });

  it('shows what All grants as green ticks, with no selects', async () => {
    const { user } = await renderSheet();
    await user.click(screen.getByRole('tab', { name: 'All' }));
    const rows = within(screen.getByTestId('api-key-preset-scopes'));

    for (const resource of ['Asset', 'Target', 'Vulnerability']) {
      expect(rows.getByTestId(`scope-granted-${resource}`)).toBeInTheDocument();
    }
    expect(rows.queryAllByRole('combobox')).toHaveLength(0);
  });

  it('lists the tabs as All, Read only, Custom and starts on Read only', async () => {
    await renderSheet();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'All',
      'Read only',
      'Custom',
    ]);
    expect(screen.getByRole('tab', { name: 'Read only' })).toHaveAttribute('data-state', 'active');
  });

  it('shows only the description of the chosen preset, without changing the block height', async () => {
    const { user } = await renderSheet();
    const read = screen.getByText('Every read permission you hold.');
    const custom = screen.getByText('Pick the permissions one by one.');
    // All three live in one grid cell; only the chosen one is exposed
    expect(read).toHaveAttribute('aria-hidden', 'false');
    expect(custom).toHaveAttribute('aria-hidden', 'true');
    expect(read.parentElement).toBe(custom.parentElement);

    await user.click(screen.getByRole('tab', { name: 'Custom' }));
    expect(custom).toHaveAttribute('aria-hidden', 'false');
    expect(read).toHaveAttribute('aria-hidden', 'true');
  });

  it('submits the write preset', async () => {
    const { user } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), 'Importer');
    await user.click(screen.getByRole('tab', { name: 'All' }));
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const data = submittedData();
    expect(data.preset).toBe('write');
    expect(data).not.toHaveProperty('scopes');
  });

  /** Picks "None / Read / Write" in the row of one resource. */
  async function pickLevel(
    user: Awaited<ReturnType<typeof renderSheet>>['user'],
    resource: string,
    level: 'None' | 'Read' | 'Write',
  ) {
    await user.click(screen.getByRole('combobox', { name: resource }));
    await user.click(await screen.findByRole('option', { name: level }));
  }

  it('submits custom scopes without a preset, and writing implies reading', async () => {
    const { user } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), 'Custom key');
    await user.click(screen.getByRole('tab', { name: 'Custom' }));

    // Every resource starts at None: nothing picked yet.
    expect(screen.getByRole('button', { name: 'Create key' })).toBeDisabled();

    await pickLevel(user, 'Asset', 'Write');
    await pickLevel(user, 'Target', 'Read');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    const data = submittedData();
    expect(data).not.toHaveProperty('preset');
    expect([...(data.scopes ?? [])].sort()).toEqual(['asset.read', 'asset.write', 'target.read']);
  });

  it('drops a resource again when it goes back to None', async () => {
    const { user } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), 'Back to none');
    await user.click(screen.getByRole('tab', { name: 'Custom' }));
    await pickLevel(user, 'Asset', 'Write');
    await pickLevel(user, 'Target', 'Read');
    await pickLevel(user, 'Asset', 'None');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect(submittedData().scopes).toEqual(['target.read']);
  });

  it('describes each resource in its info tooltip, from the API descriptions', async () => {
    const { user } = await renderSheet();
    await user.click(screen.getByRole('tab', { name: 'Custom' }));

    // Read and write lines for a resource that has both
    expect(screen.getByTestId('scope-hint-Asset')).toHaveAttribute(
      'aria-label',
      'Read: View assets. Write: Manage assets',
    );
    expect(screen.getByTestId('scope-hint-Target')).toHaveAttribute('aria-label', 'Read: View scan targets');
    // No description from the API: the bare key, never an empty tooltip
    expect(screen.getByTestId('scope-hint-Vulnerability')).toHaveAttribute(
      'aria-label',
      'vulnerability.read',
    );

    await user.hover(screen.getByTestId('scope-hint-Asset'));
    expect((await screen.findAllByText('Write: Manage assets')).length).toBeGreaterThan(0);
  });

  it('describes a preset row in its info tooltip too', async () => {
    const { user } = await renderSheet();
    // Read only grants asset.read only: no Write line
    expect(screen.getByTestId('scope-hint-Asset')).toHaveAttribute('aria-label', 'Read: View assets');
    await user.click(screen.getByRole('tab', { name: 'All' }));
    expect(screen.getByTestId('scope-hint-Asset')).toHaveAttribute('aria-label', 'Write: Manage assets');
  });

  it('only offers the scopes the user may grant', async () => {
    const { user } = await renderSheet();
    await user.click(screen.getByRole('tab', { name: 'Custom' }));

    const rows = within(screen.getByTestId('api-key-custom-scopes'));
    expect(rows.getAllByRole('combobox').map((box) => box.getAttribute('aria-label'))).toEqual([
      'Asset',
      'Target',
      'Vulnerability',
    ]);
    expect(rows.queryByRole('combobox', { name: 'Apikey' })).not.toBeInTheDocument();

    // A resource the user may only read has no Write choice.
    await user.click(rows.getByRole('combobox', { name: 'Vulnerability' }));
    expect(await screen.findByRole('option', { name: 'Read' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Write' })).not.toBeInTheDocument();
  });

  it('omits expiresAt for a key that never expires, with a visible warning', async () => {
    const { user } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), 'Forever');
    await user.click(screen.getByRole('combobox', { name: 'Expiry' }));
    await user.click(await screen.findByRole('option', { name: 'Never expires' }));

    expect(screen.getByTestId('api-key-never-warning')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const data = submittedData();
    expect(data.preset).toBe('read');
    expect(data).not.toHaveProperty('expiresAt');
  });

  it('sends a chosen number of days', async () => {
    const { user } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), 'Short lived');
    await user.click(screen.getByRole('combobox', { name: 'Expiry' }));
    await user.click(await screen.findByRole('option', { name: '7 days' }));
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const days = (Date.parse(submittedData().expiresAt as string) - Date.now()) / DAY;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
  });

  it('hands the created key to the caller and closes', async () => {
    const created: CreateApiKeyResponseDto = {
      token: 'oasm_AbCdEfGhIjKl_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG',
      apiKey: {
        id: 'k',
        name: 'x',
        publicId: 'AbCdEfGhIjKl',
        lastChars: 'xyz',
        scopes: [],
        effectiveScopes: [],
        isDegraded: false,
        permissionType: 'read',
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        disabledAt: null,
        createdAt: new Date().toISOString(),
        owner: { id: 'u', name: 'U', image: null },
      },
    };
    // The hand-off runs from the hook-level onSuccess, which still fires after an unmount
    mutate.mockImplementation(() => mutationOptions?.mutation?.onSuccess?.(created));
    const { user, onCreated, onOpenChange } = await renderSheet();
    await user.type(screen.getByLabelText('Name'), 'x');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect(onCreated).toHaveBeenCalledWith(created);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  describe('edit mode', () => {
    function key(overrides: Partial<ApiKeyDto> = {}): ApiKeyDto {
      return {
        id: 'key-1',
        name: 'CI scanner',
        publicId: 'AbCdEfGhIjKl',
        lastChars: 'xyz',
        scopes: ['asset.read', 'target.read', 'vulnerability.read'],
        effectiveScopes: ['asset.read', 'target.read', 'vulnerability.read'],
        isDegraded: false,
        permissionType: 'read',
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        disabledAt: null,
        createdAt: new Date().toISOString(),
        owner: { id: 'user-1', name: 'Alice', image: null },
        ...overrides,
      };
    }

    it('is titled as an edit, filled with the key, and has no expiry to change', async () => {
      await renderSheet(key());
      expect(screen.getByText('Edit API key')).toBeInTheDocument();
      expect(screen.getByLabelText('Name')).toHaveValue('CI scanner');
      expect(screen.queryByRole('combobox', { name: 'Expiry' })).not.toBeInTheDocument();
      expect(screen.queryByText(/limited to 1 request per second/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it("opens on the tab of the key's permission type", async () => {
      await renderSheet(key({ permissionType: 'all' }));
      expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('data-state', 'active');
    });

    it('saves a new preset together with the name, never calling create', async () => {
      const { user, onOpenChange } = await renderSheet(key());
      await user.click(screen.getByRole('tab', { name: 'All' }));
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(mutate).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith({
        id: 'key-1',
        data: { name: 'CI scanner', preset: 'write' },
      });
      // The sheet closes from the mutation's onSuccess, which this mock does not run
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it('starts the Custom tab from the permissions the key has and sends the edited list', async () => {
      const { user } = await renderSheet(
        key({ permissionType: 'custom', scopes: ['asset.write', 'target.read'] }),
      );
      expect(screen.getByRole('tab', { name: 'Custom' })).toHaveAttribute('data-state', 'active');
      expect(within(screen.getByTestId('api-key-custom-scopes')).getByRole('combobox', { name: 'Asset' })).toHaveTextContent('Write');

      // Vulnerability from None to Read
      await user.click(screen.getByRole('combobox', { name: 'Vulnerability' }));
      await user.click(await screen.findByRole('option', { name: 'Read' }));
      await user.click(screen.getByRole('button', { name: 'Save' }));

      const { data } = update.mock.calls[0][0] as { data: { scopes?: string[]; preset?: string } };
      expect(data).not.toHaveProperty('preset');
      expect([...(data.scopes ?? [])].sort()).toEqual(
        ['asset.write', 'target.read', 'vulnerability.read'].sort(),
      );
    });

    it('drops a stored permission the user can no longer grant instead of sending it', async () => {
      const { user } = await renderSheet(
        key({ permissionType: 'custom', scopes: ['asset.read', 'project.write'] }),
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));
      const { data } = update.mock.calls[0][0] as { data: { scopes: string[] } };
      expect(data.scopes).toEqual(['asset.read']);
    });

    it('cannot be saved without a name', async () => {
      const { user } = await renderSheet(key());
      await user.clear(screen.getByLabelText('Name'));
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    });
  });
});
