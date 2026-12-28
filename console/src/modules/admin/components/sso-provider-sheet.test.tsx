import { renderWithProviders, screen, waitFor, within } from '@/test/utils';
import type { SsoProviderResponseDto } from '@/services/apis/gen/queries';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SsoProviderSheet } from './sso-provider-sheet';
import { schemaUnion } from './sso-schema.fixture';

const create = vi.fn();
const update = vi.fn();
const schemas = vi.hoisted(() => ({ loading: false, failed: false }));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  useSsoProvidersControllerGetSchemas: () => ({
    data:
      schemas.loading || schemas.failed ? undefined : { schema: schemaUnion },
    isLoading: schemas.loading,
  }),
  useSsoProvidersControllerCreate: () => ({ mutate: create, isPending: false }),
  useSsoProvidersControllerUpdate: () => ({ mutate: update, isPending: false }),
  useSsoProvidersControllerPresignLogo: () => ({ mutateAsync: vi.fn() }),
  useSsoProvidersControllerConfirmLogo: () => ({ mutateAsync: vi.fn() }),
}));

const stored: SsoProviderResponseDto = {
  id: 'id-1',
  providerId: 'entra',
  name: 'Microsoft',
  type: 'entra',
  tenantId: 'contoso.onmicrosoft.com',
  issuerUrl: null,
  clientId: 'client-id',
  hasClientSecret: true,
  scopes: ['openid', 'profile'],
  enabled: true,
  pkce: true,
  allowSignUp: true,
  allowAccountLinking: false,
  roleSync: true,
  roleClaim: 'roles',
  adminRoleValues: ['OASM.Admin'],
  allowedRoleValues: ['OASM.User'],
  logoPath: null,
  logoUrl: null,
  callbackUrl: null,
  callbackPath: '/api/auth/oauth2/callback/entra',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const setup = (provider?: SsoProviderResponseDto) =>
  renderWithProviders(
    <SsoProviderSheet open onOpenChange={vi.fn()} provider={provider} />,
  );

const dialog = async () => within(await screen.findByRole('dialog'));

describe('SsoProviderSheet', () => {
  // jsdom has no ResizeObserver; the select measures itself with one
  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  beforeEach(() => {
    create.mockClear();
    update.mockClear();
    schemas.loading = false;
    schemas.failed = false;
  });

  it('renders the Entra fields from the schema, in its order, without markup per type', async () => {
    setup();
    const form = await dialog();

    const labels = (await form.findAllByText(/./, { selector: 'label' })).map(
      (l) => l.textContent,
    );
    const at = (text: string) => labels.findIndex((l) => l?.includes(text));
    expect(at('Provider ID')).toBeGreaterThan(-1);
    expect(at('Provider ID')).toBeLessThan(at('Button label'));
    expect(at('Button label')).toBeLessThan(at('Client ID'));
    expect(at('Client ID')).toBeLessThan(at('Client secret'));
    expect(form.getByLabelText(/^Directory \(tenant\) ID/)).toBeInTheDocument();
    expect(form.queryByLabelText(/^Issuer URL/)).not.toBeInTheDocument();
    expect(form.getByLabelText(/^Button label/)).toHaveValue('Microsoft');
    expect(form.getByLabelText(/^Provider ID/)).toHaveValue('entra');
    expect(
      form.getByRole('switch', { name: /Create accounts automatically/ }),
    ).toBeChecked();
    // Entra's help is the one explicit exception
    expect(form.getByText(/App registrations/)).toBeInTheDocument();
  });

  it('shows the field errors from the schema and sends nothing', async () => {
    const { user } = setup();
    const form = await dialog();

    await user.click(form.getByRole('button', { name: 'Save' }));

    expect((await form.findAllByText('Required')).length).toBe(3);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a multi-tenant Entra id with its own message', async () => {
    const { user } = setup();
    const form = await dialog();

    await user.type(form.getByLabelText(/^Directory \(tenant\) ID/), 'common');
    await user.type(form.getByLabelText(/^Client ID/), 'client-id');
    await user.type(form.getByLabelText(/^Client secret/), 'secret');
    await user.click(form.getByRole('button', { name: 'Save' }));

    expect(
      await form.findByText(/Use your own tenant ID or domain/),
    ).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it('creates a provider with the typed config', async () => {
    const { user } = setup();
    const form = await dialog();

    await user.type(
      form.getByLabelText(/^Directory \(tenant\) ID/),
      'contoso.onmicrosoft.com',
    );
    await user.type(form.getByLabelText(/^Client ID/), 'client-id');
    await user.type(form.getByLabelText(/^Client secret/), 'secret');
    await user.click(form.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const { data } = create.mock.calls[0][0] as {
      data: { type: string; config: Record<string, unknown> };
    };
    expect(data.type).toBe('entra');
    expect(data.config).toMatchObject({
      providerId: 'entra',
      name: 'Microsoft',
      tenantId: 'contoso.onmicrosoft.com',
      clientId: 'client-id',
      clientSecret: 'secret',
      scopes: ['openid', 'profile', 'email'],
      roleSync: true,
      adminRoleValues: ['OASM.Admin'],
    });
    for (const value of Object.values(data.config)) expect(value).not.toBe('');
    expect(data.config).not.toHaveProperty('logoPath');
  });

  it('re-seeds from the other type on create, keeping what was typed', async () => {
    const { user } = setup();
    const form = await dialog();

    await user.type(form.getByLabelText(/^Client ID/), 'client-id');
    await user.click(form.getByRole('combobox', { name: 'Provider' }));
    await user.click(await screen.findByRole('option', { name: /Google/ }));

    expect(form.getByLabelText(/^Issuer URL/)).toBeInTheDocument();
    expect(
      form.queryByLabelText(/^Directory \(tenant\) ID/),
    ).not.toBeInTheDocument();
    expect(form.getByLabelText(/^Button label/)).toHaveValue('Google');
    expect(form.getByLabelText(/^Provider ID/)).toHaveValue('google');
    expect(form.getByLabelText(/^Client ID/)).toHaveValue('client-id');
    expect(
      form.getByRole('switch', { name: /Create accounts automatically/ }),
    ).not.toBeChecked();
  });

  it('keeps a name the admin typed when the type changes', async () => {
    const { user } = setup();
    const form = await dialog();

    const name = form.getByLabelText(/^Button label/);
    await user.clear(name);
    await user.type(name, 'Contoso login');
    await user.click(form.getByRole('combobox', { name: 'Provider' }));
    await user.click(await screen.findByRole('option', { name: /Okta/ }));

    expect(form.getByLabelText(/^Button label/)).toHaveValue('Contoso login');
    expect(form.getByLabelText(/^Provider ID/)).toHaveValue('okta');
  });

  it('edits without the secret and with the provider id locked', async () => {
    const { user } = setup(stored);
    const form = await dialog();

    expect(form.getByLabelText(/^Provider ID/)).toBeDisabled();
    expect(form.getByLabelText(/^Client secret/)).toHaveValue('');
    expect(form.getByLabelText(/^Client secret/)).toHaveAttribute(
      'placeholder',
      expect.stringContaining('Saved'),
    );

    const name = form.getByLabelText(/^Button label/);
    await user.clear(name);
    await user.type(name, 'Contoso');
    await user.click(form.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const call = update.mock.calls[0][0] as {
      id: string;
      data: { type: string; config: Record<string, unknown> };
    };
    expect(call.id).toBe('id-1');
    expect(call.data.type).toBe('entra');
    expect(call.data.config).toMatchObject({
      providerId: 'entra',
      name: 'Contoso',
    });
    expect(call.data.config).not.toHaveProperty('clientSecret');
    expect(call.data.config).not.toHaveProperty('id');
  });

  it('has no button color field', async () => {
    setup();
    const form = await dialog();

    expect(await form.findByLabelText(/^Client ID/)).toBeInTheDocument();
    expect(form.queryByLabelText(/color/i)).not.toBeInTheDocument();
  });

  it('says so when the schemas cannot be loaded', async () => {
    schemas.failed = true;
    setup();
    const form = await dialog();

    expect(
      await form.findByText(/Could not load the provider form/),
    ).toBeInTheDocument();
  });
});
