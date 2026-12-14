import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, waitFor, within } from '@/test/utils';
import type {
  WorkspaceProxyResponseDto,
  WorkspaceProxySupportDto,
} from '@/services/apis/gen/queries';
import ProxiesSettings from './proxies-settings';

// jsdom has no ResizeObserver; the radix checkbox measures itself with one.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const create = vi.fn();
const update = vi.fn();
const enable = vi.fn();
const disable = vi.fn();
const remove = vi.fn();
const importProxies = vi.fn();

let permissions: string[];
let list: { data?: { data: WorkspaceProxyResponseDto[] }; isLoading: boolean; isError?: boolean };
let support: { data?: WorkspaceProxySupportDto; isError?: boolean };
let supportOptions: unknown;

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({
    hasPermission: (key: string) =>
      permissions.includes(key) ||
      (key.endsWith('.read') && permissions.includes(key.replace(/\.read$/, '.write'))),
    isLoading: false,
  }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useWorkspaceProxiesControllerList: () => ({ ...list, refetch: vi.fn() }),
  useWorkspaceProxiesControllerSupport: (options: unknown) => {
    supportOptions = options;
    return support;
  },
  useWorkspaceProxiesControllerCreate: () => ({ mutate: create, isPending: false }),
  useWorkspaceProxiesControllerUpdate: () => ({ mutate: update, isPending: false }),
  useWorkspaceProxiesControllerEnable: () => ({ mutate: enable, isPending: false }),
  useWorkspaceProxiesControllerDisable: () => ({ mutate: disable, isPending: false }),
  useWorkspaceProxiesControllerRemove: () => ({ mutate: remove, isPending: false }),
  useWorkspaceProxiesControllerImport: () => ({ mutate: importProxies, isPending: false }),
}));

function proxy(overrides: Partial<WorkspaceProxyResponseDto> = {}): WorkspaceProxyResponseDto {
  return {
    id: 'p-1',
    name: 'Office egress',
    protocol: 'https',
    host: 'proxy.example.com',
    port: 8080,
    enabled: false,
    hasCredentials: false,
    headerNames: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

// The test router mounts the component asynchronously.
async function renderSettings() {
  const result = renderWithProviders(<ProxiesSettings />);
  await screen.findByTestId('test-wrapper');
  return result;
}

const CLEARTEXT = 'Credentials and traffic to this proxy are sent unencrypted.';
const NO_WORKER =
  'No connected worker can route through these proxies; scans of this workspace will wait.';

describe('ProxiesSettings', () => {
  beforeEach(() => {
    for (const fn of [create, update, enable, disable, remove, importProxies]) fn.mockReset();
    permissions = ['proxy.write'];
    list = { data: { data: [proxy()] }, isLoading: false };
    support = { data: { enabledCount: 0, unsupportedTools: [], eligibleWorkerCount: 1 } };
  });

  it('renders a skeleton while loading', async () => {
    list = { isLoading: true };
    await renderSettings();
    expect(screen.getByTestId('proxies-skeleton')).toBeInTheDocument();
  });

  it('renders an empty state without proxies', async () => {
    list = { data: { data: [] }, isLoading: false };
    await renderSettings();
    expect(screen.getByText('No upstream proxies yet')).toBeInTheDocument();
  });

  it('never renders credentials', async () => {
    list = { data: { data: [proxy({ hasCredentials: true })] }, isLoading: false };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Edit Office egress' }));
    const dialog = await screen.findByRole('dialog');

    const username = within(dialog).getByLabelText('Username');
    const password = within(dialog).getByLabelText('Password');
    expect(username).toHaveValue('');
    expect(username).toHaveAttribute('autocomplete', 'off');
    expect(password).toHaveValue('');
    expect(password).toHaveAttribute('type', 'password');
    expect(password).toHaveAttribute('autocomplete', 'new-password');
    expect(within(dialog).getByText('Leave empty to keep current credentials')).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: 'Remove credentials' })).not.toBeChecked();
  });

  it('removes credentials with clearCredentials and locks the inputs', async () => {
    list = { data: { data: [proxy({ hasCredentials: true })] }, isLoading: false };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Edit Office egress' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('checkbox', { name: 'Remove credentials' }));
    expect(within(dialog).getByLabelText('Username')).toBeDisabled();
    expect(within(dialog).getByLabelText('Password')).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const [{ id, data }] = update.mock.calls[0];
    expect(id).toBe('p-1');
    expect(data).toMatchObject({ clearCredentials: true });
    expect(data).not.toHaveProperty('username');
    expect(data).not.toHaveProperty('password');
  });

  it('omits credentials on edit when left empty', async () => {
    list = { data: { data: [proxy({ hasCredentials: true })] }, isLoading: false };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Edit Office egress' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const [{ data }] = update.mock.calls[0];
    expect(data).not.toHaveProperty('username');
    expect(data).not.toHaveProperty('password');
    expect(data).not.toHaveProperty('clearCredentials');
  });

  it('warns for socks5 with credentials', async () => {
    list = {
      data: {
        data: [
          proxy({ id: 'p-1', name: 'Socks', protocol: 'socks5', hasCredentials: true }),
          proxy({ id: 'p-2', name: 'Tls', protocol: 'https', hasCredentials: true }),
        ],
      },
      isLoading: false,
    };
    await renderSettings();
    expect(screen.getAllByText(CLEARTEXT)).toHaveLength(1);
  });

  it('warns while entering credentials for an http proxy', async () => {
    list = { data: { data: [] }, isLoading: false };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Add proxy' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(CLEARTEXT)).not.toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Username'), 'scanner');
    expect(within(dialog).getByText(CLEARTEXT)).toBeInTheDocument();
  });

  it('requires username and password together', async () => {
    list = { data: { data: [] }, isLoading: false };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Add proxy' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Office');
    await user.type(within(dialog).getByLabelText('Host'), 'proxy.example.com');
    await user.type(within(dialog).getByLabelText('Port'), '8080');
    await user.type(within(dialog).getByLabelText('Username'), 'scanner');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect(
      await within(dialog).findByText('Enter both username and password, or neither'),
    ).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it('creates a proxy', async () => {
    list = { data: { data: [] }, isLoading: false };
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Add proxy' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Office');
    await user.type(within(dialog).getByLabelText('Host'), 'proxy.example.com');
    await user.type(within(dialog).getByLabelText('Port'), '8080');
    await user.type(within(dialog).getByLabelText('Username'), 'scanner');
    await user.type(within(dialog).getByLabelText('Password'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toEqual({
      data: {
        name: 'Office',
        protocol: 'http',
        host: 'proxy.example.com',
        port: 8080,
        username: 'scanner',
        password: 's3cret',
      },
    });
  });

  describe('headers', () => {
    const names = (dialog: HTMLElement) =>
      within(dialog).getAllByRole('textbox', { name: 'Header name' });
    const values = (dialog: HTMLElement) =>
      within(dialog).getAllByLabelText('Header value');

    async function openEdit(over: Partial<WorkspaceProxyResponseDto>) {
      list = { data: { data: [proxy(over)] }, isLoading: false };
      const r = await renderSettings();
      await r.user.click(screen.getByRole('button', { name: 'Edit Office egress' }));
      return { ...r, dialog: await screen.findByRole('dialog') };
    }

    it('creates a proxy with headers', async () => {
      list = { data: { data: [] }, isLoading: false };
      const { user } = await renderSettings();
      await user.click(screen.getByRole('button', { name: 'Add proxy' }));
      const dialog = await screen.findByRole('dialog');
      await user.type(within(dialog).getByLabelText('Name'), 'Office');
      await user.type(within(dialog).getByLabelText('Host'), 'proxy.example.com');
      await user.type(within(dialog).getByLabelText('Port'), '8080');
      await user.click(within(dialog).getByRole('button', { name: 'Add header' }));
      await user.type(names(dialog)[0], 'X-Session');
      await user.type(values(dialog)[0], 's1');
      await user.click(within(dialog).getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(create).toHaveBeenCalled());
      expect(create.mock.calls[0][0].data.headers).toEqual([{ name: 'X-Session', value: 's1' }]);
    });

    // Values are write-only: stored headers come back as names with empty values
    it('lists stored names without values and leaves them alone when unchanged', async () => {
      const { user, dialog } = await openEdit({ headerNames: ['X-Session'] });
      expect(names(dialog)[0]).toHaveValue('X-Session');
      expect(values(dialog)[0]).toHaveValue('');
      expect(within(dialog).getByText('Leave a value empty to keep the current one')).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(update).toHaveBeenCalled());
      expect(update.mock.calls[0][0].data).not.toHaveProperty('headers');
    });

    it('sends the whole list, without values for the ones kept', async () => {
      const { user, dialog } = await openEdit({ headerNames: ['X-Session'] });
      await user.click(within(dialog).getByRole('button', { name: 'Add header' }));
      await user.type(names(dialog)[1], 'X-Country');
      await user.type(values(dialog)[1], 'vn');
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(update).toHaveBeenCalled());
      expect(update.mock.calls[0][0].data.headers).toEqual([
        { name: 'X-Session' },
        { name: 'X-Country', value: 'vn' },
      ]);
    });

    it('removes every header with an empty list', async () => {
      const { user, dialog } = await openEdit({ headerNames: ['X-Session'] });
      await user.click(within(dialog).getByRole('button', { name: 'Remove header' }));
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(update).toHaveBeenCalled());
      expect(update.mock.calls[0][0].data.headers).toEqual([]);
    });

    it.each([
      ['Host', 'v', 'Use a valid HTTP header name'],
      ['Bad Name', 'v', 'Use a valid HTTP header name'],
      ['x-session', 'v', 'This header is already listed'],
      ['X-New', '', 'Enter a value'],
    ])('refuses %s / %j', async (name, value, message) => {
      const { user, dialog } = await openEdit({ headerNames: ['X-Session'] });
      await user.click(within(dialog).getByRole('button', { name: 'Add header' }));
      await user.type(names(dialog)[1], name);
      if (value) await user.type(values(dialog)[1], value);
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      expect(await within(dialog).findByText(new RegExp(message))).toBeInTheDocument();
      expect(update).not.toHaveBeenCalled();
    });

    it('has no headers on a socks5 proxy', async () => {
      const { dialog } = await openEdit({ protocol: 'socks5' });
      expect(within(dialog).queryByRole('button', { name: 'Add header' })).not.toBeInTheDocument();
      expect(within(dialog).getByText('SOCKS5 proxies cannot send headers.')).toBeInTheDocument();
    });
  });

  it('shows the server error message', async () => {
    list = { data: { data: [] }, isLoading: false };
    create.mockImplementation((_vars, { onError }) =>
      onError({ response: { data: { message: 'A workspace can have at most 50 proxies' } } }),
    );
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Add proxy' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Office');
    await user.type(within(dialog).getByLabelText('Host'), 'proxy.example.com');
    await user.type(within(dialog).getByLabelText('Port'), '8080');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect(
      await within(dialog).findByText('A workspace can have at most 50 proxies'),
    ).toBeInTheDocument();
  });

  it('enables through the dedicated route', async () => {
    const { user } = await renderSettings();
    await user.click(screen.getByRole('switch', { name: 'Enable Office egress' }));
    await waitFor(() => expect(enable).toHaveBeenCalledWith({ id: 'p-1' }, expect.anything()));
    expect(update).not.toHaveBeenCalled();
  });

  it('confirms before deleting', async () => {
    const { user } = await renderSettings();
    await user.click(screen.getByRole('button', { name: 'Delete Office egress' }));
    expect(remove).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith({ id: 'p-1' }, expect.anything()));
  });

  it('shows unsupported tools when a proxy is enabled', async () => {
    support = {
      data: { enabledCount: 1, unsupportedTools: ['nmap', 'httpx'], eligibleWorkerCount: 1 },
    };
    await renderSettings();
    const text = document.body.textContent ?? '';
    expect(text).toContain('nmap, httpx');
    expect(text).toMatch(/Agent network tools are disabled/);
    expect(text).not.toContain(NO_WORKER);
  });

  it('hides the support banners without an enabled proxy', async () => {
    support = { data: { enabledCount: 0, unsupportedTools: ['nmap'], eligibleWorkerCount: 0 } };
    await renderSettings();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('nmap');
    expect(text).not.toContain(NO_WORKER);
  });

  it('shows no-eligible-worker banner', async () => {
    support = { data: { enabledCount: 2, unsupportedTools: [], eligibleWorkerCount: 0 } };
    await renderSettings();
    expect(screen.getByText(NO_WORKER)).toBeInTheDocument();
  });

  it('says when the routing status cannot be loaded', async () => {
    support = { isError: true };
    await renderSettings();
    expect(screen.getByText('Could not load the routing status.')).toBeInTheDocument();
  });

  it('refreshes the routing status', async () => {
    await renderSettings();
    expect(supportOptions).toMatchObject({
      query: { refetchInterval: 30_000, refetchOnWindowFocus: true },
    });
  });

  it('hides write actions without proxy.write', async () => {
    permissions = ['proxy.read'];
    await renderSettings();
    expect(screen.getByText('Office egress')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add proxy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Office egress' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete Office egress' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  describe('import', () => {
    // jsdom's File has no text()
    const jsonFile = (text: string, name = 'proxies.json') =>
      Object.assign(new File([text], name, { type: 'application/json' }), {
        text: async () => text,
      });

    async function openImport() {
      const rendered = await renderSettings();
      await rendered.user.click(screen.getByRole('button', { name: 'Import' }));
      const dialog = await screen.findByRole('dialog');
      return { ...rendered, dialog };
    }

    it('hides Import without proxy.write', async () => {
      permissions = ['proxy.read'];
      await renderSettings();
      expect(screen.queryByRole('button', { name: 'Import' })).toBeNull();
    });

    it('imports a file and lists failures', async () => {
      importProxies.mockImplementation((_vars, { onSuccess }) =>
        onSuccess({
          createdCount: 1,
          failedCount: 1,
          results: [
            { index: 0, status: 'created', name: 'A' },
            { index: 1, status: 'failed', name: 'B', error: 'Invalid proxy fields: host' },
          ],
        }),
      );
      const { user, dialog } = await openImport();
      const entries = [
        { name: 'A', protocol: 'http', host: 'a.example.com', port: 8080 },
        { name: 'B', protocol: 'http', host: '127.0.0.1', port: 8080 },
      ];
      await user.upload(within(dialog).getByLabelText('CSV or JSON file'), jsonFile(JSON.stringify(entries)));
      await user.click(within(dialog).getByRole('button', { name: 'Import proxies' }));

      await waitFor(() => expect(importProxies).toHaveBeenCalled());
      expect(importProxies.mock.calls[0][0]).toEqual({ data: { proxies: entries } });
      expect(await within(dialog).findByText('1 created, 1 failed')).toBeInTheDocument();
      expect(within(dialog).getByText('#2 B: Invalid proxy fields: host')).toBeInTheDocument();
    });

    it('imports a CSV file', async () => {
      const { user, dialog } = await openImport();
      const csv = 'name,protocol,host,port\nA,http,a.example.com,8080\n';
      await user.upload(
        within(dialog).getByLabelText('CSV or JSON file'),
        Object.assign(new File([csv], 'proxies.csv', { type: 'text/csv' }), {
          text: async () => csv,
        }),
      );
      await user.click(within(dialog).getByRole('button', { name: 'Import proxies' }));

      await waitFor(() => expect(importProxies).toHaveBeenCalled());
      expect(importProxies.mock.calls[0][0]).toEqual({
        data: { proxies: [{ name: 'A', protocol: 'http', host: 'a.example.com', port: 8080 }] },
      });
    });

    it('names an unknown CSV column without calling the API', async () => {
      const { user, dialog } = await openImport();
      const csv = 'name,passwrd\nA,x\n';
      await user.upload(
        within(dialog).getByLabelText('CSV or JSON file'),
        Object.assign(new File([csv], 'proxies.csv', { type: 'text/csv' }), {
          text: async () => csv,
        }),
      );
      expect(await within(dialog).findByText('Unknown CSV column: passwrd')).toBeInTheDocument();
      expect(importProxies).not.toHaveBeenCalled();
    });

    it('lists a failed entry without a name by its row only', async () => {
      importProxies.mockImplementation((_vars, { onSuccess }) =>
        onSuccess({
          createdCount: 0,
          failedCount: 1,
          results: [{ index: 1, status: 'failed', error: 'Invalid proxy fields: name' }],
        }),
      );
      const { user, dialog } = await openImport();
      await user.upload(within(dialog).getByLabelText('CSV or JSON file'), jsonFile('[{}, {}]'));
      await user.click(within(dialog).getByRole('button', { name: 'Import proxies' }));

      expect(await within(dialog).findByText('#2: Invalid proxy fields: name')).toBeInTheDocument();
    });

    it('rejects a file over 1 MB without calling the API', async () => {
      const { user, dialog } = await openImport();
      await user.upload(
        within(dialog).getByLabelText('CSV or JSON file'),
        jsonFile(`[${' '.repeat(1_048_576)}]`),
      );
      expect(await within(dialog).findByText('The file is larger than 1 MB.')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Import proxies' })).toBeDisabled();
      expect(importProxies).not.toHaveBeenCalled();
    });

    it('shows an error when the file cannot be read', async () => {
      const { user, dialog } = await openImport();
      const unreadable = Object.assign(new File(['x'], 'proxies.json'), {
        text: () => Promise.reject(new Error('NotReadableError')),
      });
      await user.upload(within(dialog).getByLabelText('CSV or JSON file'), unreadable);
      expect(await within(dialog).findByText('The file could not be read.')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Import proxies' })).toBeDisabled();
    });

    it('keeps the last chosen file when an earlier one finishes reading later', async () => {
      const { user, dialog } = await openImport();
      let finishSlow: (text: string) => void = () => {};
      const slow = Object.assign(new File(['x'], 'slow.json'), {
        text: () => new Promise<string>((resolve) => (finishSlow = resolve)),
      });
      const input = within(dialog).getByLabelText('CSV or JSON file');
      await user.upload(input, slow);
      await user.upload(input, jsonFile('{"name":'));
      expect(await within(dialog).findByText('The file is not valid JSON.')).toBeInTheDocument();

      finishSlow('[{"name":"A"}]');
      await new Promise((r) => setTimeout(r, 0));
      expect(within(dialog).getByText('The file is not valid JSON.')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Import proxies' })).toBeDisabled();
    });

    it('shows a parse error without calling the API', async () => {
      const { user, dialog } = await openImport();
      await user.upload(within(dialog).getByLabelText('CSV or JSON file'), jsonFile('{"name":'));
      expect(await within(dialog).findByText('The file is not valid JSON.')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Import proxies' })).toBeDisabled();
      expect(importProxies).not.toHaveBeenCalled();
    });
  });
});
