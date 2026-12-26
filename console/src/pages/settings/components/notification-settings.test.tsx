import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders, screen, waitFor, within } from '@/test/utils';
import { orvalClient } from '@/services/apis/axios-client';
import {
  getIntegrationsControllerGetManyIntegrationsQueryKey,
  type NotificationSettingDto,
  type UpdateNotificationSettingDto,
} from '@/services/apis/gen/queries';
import { toast } from 'sonner';
import NotificationSettings from './notification-settings';

vi.mock('@/services/apis/axios-client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  orvalClient: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

let permissions: string[];
vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({
    hasPermission: (key: string) => permissions.includes(key),
    isLoading: false,
  }),
}));

const slack = (id: string, name: string, enabled: boolean) => ({
  id,
  name,
  appType: 'slack',
  icon: '/static/images/integrations/slack.svg',
  enabled,
});

let settings: NotificationSettingDto[];
let loadFails: boolean;
/** PATCH requests stay open until the test settles them. */
let patches: {
  body: UpdateNotificationSettingDto;
  resolve: () => void;
  reject: (error: unknown) => void;
}[];

function mockApi() {
  vi.mocked(orvalClient).mockImplementation(((config: {
    method: string;
    data?: UpdateNotificationSettingDto;
  }) => {
    if (config.method === 'GET') {
      return loadFails
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ data: structuredClone(settings) });
    }
    return new Promise<unknown>((resolve, reject) => {
      patches.push({ body: config.data!, resolve: () => resolve({}), reject });
    });
  }) as unknown as typeof orvalClient);
}

async function renderSettings() {
  const result = renderWithProviders(<NotificationSettings />);
  await screen.findByTestId('test-wrapper');
  return result;
}

const header = (name: string) => screen.findByRole('button', { name });
const toggle = (name: string) => screen.getByRole('switch', { name });

const PUSH = 'New assets Push notifications';
const SEC = 'New assets Slack SecOps';
const SCOPE = 'Integration switches apply to the whole workspace.';
const HINT = `${SCOPE} You need permission to manage integrations to change them.`;

describe('NotificationSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissions = ['integration.write'];
    loadFails = false;
    patches = [];
    settings = [
      {
        type: 'ASSET_NEW_DETECT',
        icon: '/static/images/notifications/asset_new_detect.svg',
        inApp: true,
        integrations: [slack('i-1', 'Slack SecOps', false), slack('i-2', 'Slack Dev', true)],
      },
      {
        type: 'WORKSPACE_INVITATION',
        icon: '/static/images/notifications/workspace_invitation.svg',
        inApp: false,
        integrations: [],
      },
    ];
    mockApi();
  });

  it('renders one collapsed row per type in API order with one logo per app', async () => {
    const { user } = await renderSettings();
    const assets = await header('New assets');

    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'New assets',
      'Workspace invitation',
    ]);
    expect(assets).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(within(assets).getAllByTestId('app-logo-slack')).toHaveLength(1);
    expect(within(assets).getByTestId('type-icon')).toBeInTheDocument();

    await user.click(assets);
    expect(assets).toHaveAttribute('aria-expanded', 'true');
    expect(toggle(PUSH)).toBeChecked();
    expect(toggle(SEC)).not.toBeChecked();
    expect(toggle('New assets Slack Dev')).toBeChecked();
    // Those who can switch are told it is not a personal setting.
    expect(toggle(SEC)).toHaveAccessibleDescription(SCOPE);
    expect(toggle(PUSH)).not.toHaveAccessibleDescription();
  });

  it('shows only the push line for a type without integrations', async () => {
    const { user } = await renderSettings();
    await user.click(await header('Workspace invitation'));

    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(toggle('Workspace invitation Push notifications')).not.toBeChecked();
  });

  it('sends the push change at once and shows it before the answer', async () => {
    const { user, queryClient } = await renderSettings();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(await header('New assets'));
    await user.click(toggle(PUSH));

    await waitFor(() => expect(toggle(PUSH)).not.toBeChecked());
    expect(patches.map((p) => p.body)).toEqual([{ type: 'ASSET_NEW_DETECT', enabled: false }]);

    // A second click waits for the first request.
    await user.click(toggle(PUSH));
    expect(patches).toHaveLength(1);

    settings[0]!.inApp = false;
    patches[0]!.resolve();
    await waitFor(() => expect(toggle(PUSH)).not.toHaveAttribute('aria-disabled'));
    expect(toggle(PUSH)).not.toBeChecked();
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: getIntegrationsControllerGetManyIntegrationsQueryKey(),
    });
  });

  it('sends the integration id and refreshes the integrations', async () => {
    const { user, queryClient } = await renderSettings();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(await header('New assets'));
    await user.click(toggle(SEC));

    await waitFor(() => expect(toggle(SEC)).toBeChecked());
    expect(patches[0]!.body).toEqual({
      type: 'ASSET_NEW_DETECT',
      enabled: true,
      integrationId: 'i-1',
    });

    settings[0]!.integrations[0]!.enabled = true;
    patches[0]!.resolve();
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: getIntegrationsControllerGetManyIntegrationsQueryKey(),
      }),
    );
  });

  it('rolls back only the switch that failed', async () => {
    const { user } = await renderSettings();
    await user.click(await header('New assets'));
    await user.click(toggle(PUSH));
    await user.click(toggle(SEC));
    await waitFor(() => expect(patches).toHaveLength(2));

    patches[0]!.reject(new Error('boom'));

    await waitFor(() => expect(toggle(PUSH)).toBeChecked());
    expect(toggle(SEC)).toBeChecked();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('Could not change the notification setting.');
  });

  it('disables integration switches without integration.write', async () => {
    permissions = [];
    const { user } = await renderSettings();
    await user.click(await header('New assets'));

    expect(toggle(SEC)).toBeDisabled();
    expect(toggle(SEC)).toHaveAccessibleDescription(HINT);
    expect(toggle(PUSH)).toBeEnabled();
    await user.click(toggle(SEC));
    expect(patches).toHaveLength(0);
  });

  it('shows a skeleton while loading', async () => {
    vi.mocked(orvalClient).mockImplementation(
      (() => new Promise(() => {})) as unknown as typeof orvalClient,
    );
    await renderSettings();
    expect(screen.getByTestId('notifications-skeleton')).toBeInTheDocument();
  });

  it('shows an error when the settings cannot be loaded', async () => {
    loadFails = true;
    await renderSettings();
    expect(
      await screen.findByText('Could not load the notification settings.'),
    ).toBeInTheDocument();
  });
});
