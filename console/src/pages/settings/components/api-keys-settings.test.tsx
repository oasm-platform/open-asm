import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, waitFor, within } from '@/test/utils';
import type {
  ApiKeyDto,
  CreateApiKeyDto,
  CreateApiKeyResponseDto,
} from '@/services/apis/gen/queries';
import { formatDate } from '@/lib/date-locale';
import ApiKeysSettings from './api-keys-settings';

// jsdom has no ResizeObserver; the radix checkbox and tabs measure with one.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const disable = vi.fn();
const enable = vi.fn();
const remove = vi.fn();
const update = vi.fn();
const create = vi.fn();
let createOptions:
  | { mutation?: { onSuccess?: (created: CreateApiKeyResponseDto) => void } }
  | undefined;
const TOKEN = 'oasm_AbCdEfGhIjKl_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';

let permissions: string[];
let ownKeys: { data?: ApiKeyDto[]; isLoading: boolean; isError?: boolean };
let workspaceParams: Record<string, unknown> | undefined;
type WorkspaceKeysResult = {
  data?: { data: ApiKeyDto[]; pageCount: number };
  isLoading: boolean;
  isError?: boolean;
};
let workspaceKeys: WorkspaceKeysResult;
// Per-page override of workspaceKeys, for tests that move between pages.
let workspaceByPage: Record<number, WorkspaceKeysResult> | undefined;

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({
    hasPermission: (key: string) => permissions.includes(key) || permissions.includes('*'),
    isLoading: false,
  }),
}));

vi.mock('@/utils/authClient', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}));

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceState: () => ({ state: { selectedWorkspaceId: 'ws-1' } }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useApiKeysControllerList: () => ownKeys,
  useApiKeysControllerListWorkspace: (params: Record<string, unknown>) => {
    workspaceParams = params;
    return workspaceByPage?.[params.page as number] ?? workspaceKeys;
  },
  useApiKeysControllerDisable: () => ({ mutate: disable, isPending: false }),
  useApiKeysControllerEnable: () => ({ mutate: enable, isPending: false }),
  useApiKeysControllerRemove: () => ({ mutate: remove, isPending: false }),
  useApiKeysControllerUpdate: () => ({ mutate: update, isPending: false }),
  useApiKeysControllerCreate: (options: typeof createOptions) => {
    createOptions = options;
    return { mutate: create, reset: vi.fn(), isPending: false };
  },
  useApiKeysControllerGrantableScopes: () => ({
    data: {
      scopes: ['asset.read', 'asset.write', 'target.read'],
      presets: { read: ['asset.read', 'target.read'], write: ['asset.write', 'target.read'] },
    },
    isLoading: false,
    isError: false,
  }),
  useWorkspacesControllerGetWorkspaceMembers: () => ({
    data: [{ id: 'member-2', user: { id: 'user-2', name: 'Bob Builder', image: null } }],
  }),
}));

const DAY = 86_400_000;

function apiKey(overrides: Partial<ApiKeyDto> = {}): ApiKeyDto {
  return {
    id: 'key-1',
    name: 'CI scanner',
    publicId: 'AbCdEfGhIjKl',
    lastChars: 'xyz',
    scopes: ['asset.read', 'target.read'],
    effectiveScopes: ['asset.read', 'target.read'],
    isDegraded: false,
    permissionType: 'read',
    status: 'active',
    expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
    lastUsedAt: new Date(Date.now() - DAY).toISOString(),
    disabledAt: null,
    createdAt: new Date(Date.now() - 10 * DAY).toISOString(),
    owner: { id: 'user-1', name: 'Alice Owner', image: null },
    ...overrides,
  };
}

// The test router mounts the component asynchronously.
async function renderSettings() {
  const result = renderWithProviders(<ApiKeysSettings />);
  await screen.findByTestId('test-wrapper');
  return result;
}

describe('ApiKeysSettings', () => {
  beforeEach(() => {
    disable.mockReset();
    enable.mockReset();
    remove.mockReset();
    update.mockReset();
    create.mockReset();
    permissions = ['apikey.write'];
    ownKeys = { data: [apiKey()], isLoading: false };
    workspaceKeys = { data: { data: [], pageCount: 1 }, isLoading: false };
    workspaceParams = undefined;
    workspaceByPage = undefined;
  });

  it('renders a skeleton while loading', async () => {
    ownKeys = { isLoading: true };
    await renderSettings();
    expect(screen.getByTestId('api-keys-skeleton')).toBeInTheDocument();
  });

  it('renders an empty state without keys', async () => {
    ownKeys = { data: [], isLoading: false };
    await renderSettings();
    expect(screen.getByText('No API keys yet')).toBeInTheDocument();
  });

  it('shows the columns name, key, status, permissions, created by, created, expires and last used', async () => {
    await renderSettings();
    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual([
      '', // select-all checkbox
      'Name',
      'Key',
      'Status',
      'Permissions',
      'Created by',
      'Created',
      'Expires',
      'Last used',
      '',
    ]);
  });

  it('shows the name, token prefix, status, creator and the three dates of a key', async () => {
    const key = apiKey();
    ownKeys = { data: [key], isLoading: false };
    await renderSettings();
    const row = screen.getByTestId('api-key-row');
    expect(within(row).getByText('CI scanner')).toBeInTheDocument();
    // The first part and the last 3 characters of the key have a column of their own, not a line under the name
    const prefix = within(row).getByText('oasm_AbCdEfGhIjKl_…xyz');
    expect(prefix.closest('td')).not.toBe(within(row).getByText('CI scanner').closest('td'));
    expect(within(row).getByText('Active')).toBeInTheDocument();
    expect(within(row).getByText('Alice Owner')).toBeInTheDocument();
    expect(within(row).getByText(formatDate(key.createdAt, 'PP'))).toBeInTheDocument();
    expect(within(row).getByText(formatDate(key.expiresAt, 'PP'))).toBeInTheDocument();
    expect(within(row).getByText(/^Last used /)).toBeInTheDocument();
  });

  it('labels each key All, Read only or Custom from its permission type', async () => {
    ownKeys = {
      data: [
        apiKey({ id: 'a', name: 'Everything', permissionType: 'all' }),
        apiKey({ id: 'r', name: 'Reader', permissionType: 'read' }),
        apiKey({ id: 'c', name: 'Picked', permissionType: 'custom' }),
      ],
      isLoading: false,
    };
    await renderSettings();
    const badges = screen.getAllByTestId('api-key-permission').map((cell) => cell.textContent);
    expect(badges).toEqual(['All', 'Read only', 'Custom']);
  });

  it('lists only the effective scopes and one general note for degraded keys', async () => {
    ownKeys = {
      data: [
        apiKey({
          id: 'key-1',
          // x.write degraded to x.read, vulnerability.read lost entirely
          scopes: ['asset.write', 'target.read', 'vulnerability.read'],
          effectiveScopes: ['asset.read', 'target.read'],
          isDegraded: true,
        }),
        apiKey({
          id: 'key-2',
          name: 'Other key',
          scopes: ['project.write'],
          effectiveScopes: ['project.read'],
          isDegraded: true,
        }),
      ],
      isLoading: false,
    };
    const ui = await renderSettings();

    // Only the effective scopes reach the permission tooltip, never the lost ones
    const { user } = ui;
    await user.hover(screen.getAllByTestId('api-key-permission')[0]);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('asset.read, target.read');
    expect(tooltip).not.toHaveTextContent('asset.write');
    expect(tooltip).not.toHaveTextContent('vulnerability.read');

    const notes = screen.getAllByText(
      "Some permissions are no longer available because the key owner's current permissions changed.",
    );
    expect(notes).toHaveLength(1);
    expect(screen.getAllByTestId('api-key-degraded-note')).toHaveLength(1);
  });

  it('shows no note when no key is degraded', async () => {
    await renderSettings();
    expect(screen.queryByTestId('api-key-degraded-note')).not.toBeInTheDocument();
  });

  it('labels a key that lost every permission', async () => {
    ownKeys = {
      data: [apiKey({ effectiveScopes: [], isDegraded: true })],
      isLoading: false,
    };
    await renderSettings();
    expect(screen.getByText('No longer has permissions')).toBeInTheDocument();
    expect(screen.queryByText('asset.read')).not.toBeInTheDocument();
  });

  it('shows Never expires and Never used', async () => {
    ownKeys = {
      data: [apiKey({ expiresAt: null, lastUsedAt: null })],
      isLoading: false,
    };
    await renderSettings();
    expect(screen.getByText('Never expires')).toBeInTheDocument();
    expect(screen.getByText('Never used')).toBeInTheDocument();
  });

  it('flags an active key unused for 90+ days, and only that one', async () => {
    ownKeys = {
      data: [
        apiKey({ id: 'old', name: 'Old key', lastUsedAt: new Date(Date.now() - 120 * DAY).toISOString() }),
        apiKey({ id: 'fresh', name: 'Fresh key' }),
      ],
      isLoading: false,
    };
    await renderSettings();
    expect(screen.getAllByText('Unused for 90+ days')).toHaveLength(1);
  });

  it('shows disabled and expired keys with their own status', async () => {
    ownKeys = {
      data: [
        apiKey({ id: 'a', name: 'Off key', status: 'disabled', disabledAt: new Date().toISOString() }),
        apiKey({ id: 'b', name: 'Late key', status: 'expired', expiresAt: new Date(Date.now() - DAY).toISOString() }),
      ],
      isLoading: false,
    };
    await renderSettings();
    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.queryByText('Revoked')).not.toBeInTheDocument();
  });

  describe('row menu', () => {
    type User = Awaited<ReturnType<typeof renderSettings>>['user'];

    async function openMenu(user: User, row = 0) {
      const rows = screen.getAllByTestId('api-key-row');
      await user.click(within(rows[row]).getByRole('button', { name: 'Actions' }));
    }

    it('has no revoke button any more, only the three-dot menu', async () => {
      await renderSettings();
      expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Actions' })).toBeInTheDocument();
    });

    it('lists Edit, Disable and Delete for an active key you own', async () => {
      const { user } = await renderSettings();
      await openMenu(user);
      expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Disable' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Enable' })).not.toBeInTheDocument();
    });

    it('disables an active key straight from the menu', async () => {
      const { user } = await renderSettings();
      await openMenu(user);
      await user.click(await screen.findByRole('menuitem', { name: 'Disable' }));
      expect(disable).toHaveBeenCalledWith({ data: { ids: ['key-1'] } }, expect.any(Object));
      expect(enable).not.toHaveBeenCalled();
    });

    it('offers Enable instead of Disable on a disabled key', async () => {
      ownKeys = {
        data: [apiKey({ status: 'disabled', disabledAt: new Date().toISOString() })],
        isLoading: false,
      };
      const { user } = await renderSettings();
      await openMenu(user);
      await user.click(await screen.findByRole('menuitem', { name: 'Enable' }));
      expect(enable).toHaveBeenCalledWith({ data: { ids: ['key-1'] } }, expect.any(Object));
      expect(screen.queryByRole('menuitem', { name: 'Disable' })).not.toBeInTheDocument();
    });

    it('cannot switch an expired key on or off, but can still delete it', async () => {
      ownKeys = {
        data: [apiKey({ status: 'expired', expiresAt: new Date(Date.now() - DAY).toISOString() })],
        isLoading: false,
      };
      const { user } = await renderSettings();
      await openMenu(user);
      expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Disable' })).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Enable' })).not.toBeInTheDocument();
    });

    it('deletes a key only after confirmation', async () => {
      const { user } = await renderSettings();
      await openMenu(user);
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      expect(remove).not.toHaveBeenCalled();
      expect(await screen.findByText('Delete API key')).toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: 'Delete key' }));
      expect(remove).toHaveBeenCalledWith({ data: { ids: ['key-1'] } }, expect.any(Object));
    });

    it('opens the edit sheet filled with the key, and saves the new name', async () => {
      const { user } = await renderSettings();
      await openMenu(user);
      await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));

      const name = await screen.findByLabelText('Name');
      expect(name).toHaveValue('CI scanner');
      await user.clear(name);
      await user.type(name, 'Renamed scanner');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(update).toHaveBeenCalledWith({
        id: 'key-1',
        data: { name: 'Renamed scanner', preset: 'read' },
      });
    });

    it("does not offer Edit on someone else's key, but still Disable and Delete", async () => {
      permissions = ['apikey.write', 'apikey.manage', 'member.read'];
      workspaceKeys = {
        data: {
          data: [apiKey({ id: 'k9', name: 'Bob key', owner: { id: 'user-2', name: 'Bob Builder', image: null } })],
          pageCount: 1,
        },
        isLoading: false,
      };
      const { user } = await renderSettings();
      await user.click(screen.getByRole('tab', { name: 'All workspace keys' }));
      await screen.findByText('Bob key');
      await openMenu(user);
      expect(await screen.findByRole('menuitem', { name: 'Disable' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument();
    });
  });

  it('has no workspace tab without apikey.manage', async () => {
    await renderSettings();
    expect(screen.queryByRole('tab', { name: 'All workspace keys' })).not.toBeInTheDocument();
  });

  it('shows every key of the workspace with its owner under apikey.manage', async () => {
    permissions = ['apikey.write', 'apikey.manage', 'member.read'];
    workspaceKeys = {
      data: {
        data: [apiKey({ id: 'k9', name: 'Bob key', owner: { id: 'user-2', name: 'Bob Builder', image: null } })],
        pageCount: 1,
      },
      isLoading: false,
    };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('tab', { name: 'All workspace keys' }));
    const row = await screen.findByText('Bob key');
    expect(row).toBeInTheDocument();
    expect(screen.getAllByText('Bob Builder').length).toBeGreaterThan(0);
    expect(screen.getByRole('columnheader', { name: 'Created by' })).toBeInTheDocument();
  });

  describe('search and filters', () => {
    beforeEach(() => {
      ownKeys = {
        data: [
          apiKey({ id: 'k1', name: 'CI scanner', publicId: 'AbCdEfGhIjKl' }),
          apiKey({ id: 'k2', name: 'Importer', publicId: 'ZzZzZzZzZzZz', status: 'disabled', disabledAt: new Date().toISOString() }),
        ],
        isLoading: false,
      };
    });

    it('filters your own keys by name as you type', async () => {
      const { user } = await renderSettings();
      expect(screen.getAllByTestId('api-key-row')).toHaveLength(2);

      await user.type(screen.getByRole('textbox', { name: 'Search by name or key…' }), 'ci SCAN');
      const rows = screen.getAllByTestId('api-key-row');
      expect(rows).toHaveLength(1);
      expect(within(rows[0]).getByText('CI scanner')).toBeInTheDocument();
    });

    it('also matches the key prefix', async () => {
      const { user } = await renderSettings();
      await user.type(screen.getByRole('textbox', { name: 'Search by name or key…' }), 'zzzz');
      const rows = screen.getAllByTestId('api-key-row');
      expect(rows).toHaveLength(1);
      expect(within(rows[0]).getByText('Importer')).toBeInTheDocument();
    });

    it('also matches the last 3 characters of the key', async () => {
      ownKeys = {
        data: [
          apiKey({ id: 'k1', name: 'CI scanner', publicId: 'AbCdEfGhIjKl', lastChars: 'q7Z' }),
          apiKey({ id: 'k2', name: 'Importer', publicId: 'ZzZzZzZzZzZz', lastChars: 'k2M' }),
        ],
        isLoading: false,
      };
      const { user } = await renderSettings();
      expect(screen.getByText('oasm_AbCdEfGhIjKl_…q7Z')).toBeInTheDocument();
      expect(screen.getByText('oasm_ZzZzZzZzZzZz_…k2M')).toBeInTheDocument();

      await user.type(screen.getByRole('textbox', { name: 'Search by name or key…' }), 'k2M');
      const rows = screen.getAllByTestId('api-key-row');
      expect(rows).toHaveLength(1);
      expect(within(rows[0]).getByText('Importer')).toBeInTheDocument();
    });

    it('filters your own keys by status', async () => {
      const { user } = await renderSettings();
      await user.click(screen.getByRole('combobox', { name: 'Status' }));
      await user.click(await screen.findByRole('option', { name: 'Disabled' }));

      const rows = screen.getAllByTestId('api-key-row');
      expect(rows).toHaveLength(1);
      expect(within(rows[0]).getByText('Importer')).toBeInTheDocument();
    });

    it('says nothing matches, instead of the empty-state of a user with no keys', async () => {
      const { user } = await renderSettings();
      await user.type(screen.getByRole('textbox', { name: 'Search by name or key…' }), 'nothing like this');
      expect(screen.getByTestId('api-keys-no-match')).toHaveTextContent('No keys match your filters.');
      expect(screen.queryByTestId('api-key-row')).not.toBeInTheDocument();
    });

    it('sends the workspace tab search, status and member to the server, from page 1', async () => {
      permissions = ['apikey.write', 'apikey.manage', 'member.read'];
      const { user } = await renderSettings();
      await user.click(screen.getByRole('tab', { name: 'All workspace keys' }));
      expect(workspaceParams).toEqual({ page: 1, limit: 20 });

      await user.type(screen.getByRole('textbox', { name: 'Search by name or key…' }), 'bob');
      // The search waits for a pause in typing
      await waitFor(() => expect(workspaceParams).toMatchObject({ page: 1, search: 'bob' }));

      await user.click(screen.getByRole('combobox', { name: 'Status' }));
      await user.click(await screen.findByRole('option', { name: 'Disabled' }));
      await waitFor(() =>
        expect(workspaceParams).toEqual({ page: 1, limit: 20, search: 'bob', status: 'disabled' }),
      );

      await user.click(screen.getByRole('combobox', { name: 'Member' }));
      await user.click(await screen.findByRole('option', { name: 'Bob Builder' }));
      await waitFor(() =>
        expect(workspaceParams).toEqual({
          page: 1,
          limit: 20,
          memberId: 'member-2',
          search: 'bob',
          status: 'disabled',
        }),
      );
    });

    it('steps back to the last page when the current one is gone, instead of an empty page without paging', async () => {
      permissions = ['apikey.write', 'apikey.manage', 'member.read'];
      workspaceKeys = {
        data: { data: [apiKey({ id: 'k9', name: 'Bob key' })], pageCount: 2 },
        isLoading: false,
      };
      // Page 2 no longer exists (a bulk delete emptied it): the server reports a single page
      workspaceByPage = { 2: { data: { data: [], pageCount: 1 }, isLoading: false } };
      const { user } = await renderSettings();
      await user.click(screen.getByRole('tab', { name: 'All workspace keys' }));
      await screen.findByText('Bob key');

      await user.click(screen.getByRole('link', { name: /next/i }));

      await waitFor(() => expect(workspaceParams).toMatchObject({ page: 1 }));
      expect(await screen.findByText('Bob key')).toBeInTheDocument();
    });

    it('stays on page 1 when the workspace has no keys at all (the server reports 0 pages)', async () => {
      permissions = ['apikey.write', 'apikey.manage', 'member.read'];
      workspaceKeys = { data: { data: [], pageCount: 0 }, isLoading: false };
      const { user } = await renderSettings();
      await user.click(screen.getByRole('tab', { name: 'All workspace keys' }));

      await waitFor(() => expect(workspaceParams).toMatchObject({ page: 1 }));
      expect(workspaceParams).not.toMatchObject({ page: 0 });
    });

    it('keeps the toolbar in one place: the create button sits in it, not in a separate row', async () => {
      await renderSettings();
      const toolbarSearch = screen.getByRole('textbox', { name: 'Search by name or key…' });
      const create = screen.getByRole('button', { name: 'Create API key' });
      expect(toolbarSearch.closest('div[class*="flex-wrap"]')).toContainElement(create);
    });
  });

  describe('bulk selection', () => {
    beforeEach(() => {
      ownKeys = {
        data: [
          apiKey({ id: 'k1', name: 'CI scanner', publicId: 'AbCdEfGhIjKl' }),
          apiKey({ id: 'k2', name: 'Importer', publicId: 'ZzZzZzZzZzZz' }),
          apiKey({ id: 'k3', name: 'Reporter', publicId: 'QqQqQqQqQqQq' }),
        ],
        isLoading: false,
      };
    });

    const rowCheckbox = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` });
    const selectAll = () => screen.getByRole('checkbox', { name: 'Select all keys' });

    it('has a checkbox on every row and in the header, and no bar until something is picked', async () => {
      await renderSettings();
      expect(screen.getAllByRole('checkbox')).toHaveLength(4);
      expect(screen.queryByTestId('api-keys-bulk-bar')).not.toBeInTheDocument();
    });

    it('shows how many keys are selected, with the header checkbox half-checked', async () => {
      const { user } = await renderSettings();
      await user.click(rowCheckbox('CI scanner'));
      await user.click(rowCheckbox('Reporter'));

      expect(screen.getByTestId('api-keys-bulk-bar')).toHaveTextContent('Selected: 2');
      expect(selectAll()).toHaveAttribute('aria-checked', 'mixed');
    });

    it('selects and clears every key from the header checkbox', async () => {
      const { user } = await renderSettings();
      await user.click(selectAll());
      expect(screen.getByTestId('api-keys-bulk-bar')).toHaveTextContent('Selected: 3');
      expect(selectAll()).toHaveAttribute('aria-checked', 'true');

      await user.click(selectAll());
      expect(screen.queryByTestId('api-keys-bulk-bar')).not.toBeInTheDocument();
    });

    it('disables all the selected keys with one call carrying every id', async () => {
      const { user } = await renderSettings();
      await user.click(rowCheckbox('CI scanner'));
      await user.click(rowCheckbox('Importer'));
      const bar = within(screen.getByTestId('api-keys-bulk-bar'));
      await user.click(bar.getByRole('button', { name: 'Disable' }));

      expect(disable).toHaveBeenCalledTimes(1);
      expect(disable).toHaveBeenCalledWith({ data: { ids: ['k1', 'k2'] } }, expect.any(Object));
    });

    it('deletes the selected keys only after confirmation, in one call', async () => {
      const { user } = await renderSettings();
      await user.click(selectAll());
      const bar = within(screen.getByTestId('api-keys-bulk-bar'));
      await user.click(bar.getByRole('button', { name: 'Delete' }));

      expect(remove).not.toHaveBeenCalled();
      expect(await screen.findByText('Delete selected API keys')).toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: 'Delete keys' }));
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith({ data: { ids: ['k1', 'k2', 'k3'] } }, expect.any(Object));
    });

    it('clears the selection with Clear', async () => {
      const { user } = await renderSettings();
      await user.click(rowCheckbox('Importer'));
      await user.click(within(screen.getByTestId('api-keys-bulk-bar')).getByRole('button', { name: 'Clear selection' }));
      expect(screen.queryByTestId('api-keys-bulk-bar')).not.toBeInTheDocument();
      expect(rowCheckbox('Importer')).toHaveAttribute('aria-checked', 'false');
    });

    it('drops a key from the selection when a filter hides it', async () => {
      const { user } = await renderSettings();
      await user.click(selectAll());
      expect(screen.getByTestId('api-keys-bulk-bar')).toHaveTextContent('Selected: 3');

      await user.type(screen.getByRole('textbox', { name: 'Search by name or key…' }), 'Importer');
      expect(screen.getAllByTestId('api-key-row')).toHaveLength(1);
      expect(screen.getByTestId('api-keys-bulk-bar')).toHaveTextContent('Selected: 1');
    });

    it('keeps a row selected visibly, and centres the cells vertically', async () => {
      const { user } = await renderSettings();
      await user.click(rowCheckbox('Importer'));
      const row = screen.getAllByTestId('api-key-row')[1];
      expect(row).toHaveAttribute('data-state', 'selected');
      for (const cell of row.querySelectorAll('td')) {
        expect(cell.className).not.toContain('align-top');
      }
      expect(within(row).getByText('Importer').closest('td')?.className).toContain('align-middle');
    });
  });

  it('shows a created token once and discards it when closed', async () => {
    create.mockImplementation((_vars: { data: CreateApiKeyDto }) =>
      createOptions?.mutation?.onSuccess?.({ apiKey: apiKey({ name: 'Brand new' }), token: TOKEN }),
    );
    const { user } = await renderSettings();

    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    await user.type(await screen.findByLabelText('Name'), 'Brand new');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    expect(await screen.findByTestId('api-key-token')).toHaveTextContent(TOKEN);
    expect(
      screen.getByText(/This is the only time the key is shown/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText(TOKEN)).not.toBeInTheDocument());
    expect(screen.queryByTestId('api-key-token')).not.toBeInTheDocument();
  });
});
