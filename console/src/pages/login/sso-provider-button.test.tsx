import { renderWithProviders, screen } from '@/test/utils';
import type { PublicSsoProviderDto } from '@/services/apis/gen/queries';
import { fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SsoProviderButton } from './sso-provider-button';

const provider = (overrides: Partial<PublicSsoProviderDto> = {}): PublicSsoProviderDto => ({
  providerId: 'entra',
  name: 'Microsoft',
  type: 'entra',
  logoUrl: null,
  ...overrides,
});

const setup = (overrides: Partial<PublicSsoProviderDto> = {}, onSelect = vi.fn()) =>
  renderWithProviders(
    <SsoProviderButton
      provider={provider(overrides)}
      pending={false}
      disabled={false}
      onSelect={onSelect}
    />,
  );

const icon = (button: HTMLElement) => button.querySelector('img');

describe('SsoProviderButton', () => {
  it('shows the uploaded logo first', async () => {
    setup({ logoUrl: 'https://cdn.example.com/logo.png' });
    const button = await screen.findByRole('button', { name: /Continue with Microsoft/ });

    expect(icon(button)).toHaveAttribute('src', 'https://cdn.example.com/logo.png');
    expect(icon(button)).toHaveAttribute('alt', '');
  });

  it('falls back to the logo of the type', async () => {
    setup();
    const button = await screen.findByRole('button', { name: /Continue with Microsoft/ });

    expect(icon(button)).toHaveAttribute('src', '/api/static/images/sso/entra.svg');
  });

  it('falls back from the uploaded logo to the type logo, then to a key icon', async () => {
    setup({ logoUrl: 'https://cdn.example.com/gone.png' });
    const button = await screen.findByRole('button', { name: /Continue with Microsoft/ });

    fireEvent.error(icon(button)!);
    expect(icon(button)).toHaveAttribute('src', '/api/static/images/sso/entra.svg');

    fireEvent.error(icon(button)!);
    expect(icon(button)).toBeNull();
    expect(button.querySelector('svg')).not.toBeNull();
  });

  it('is the default outline button of the theme, with no inline style', async () => {
    setup();
    const button = await screen.findByRole('button', { name: /Continue with Microsoft/ });

    expect(button.getAttribute('style')).toBeNull();
    expect(button).toHaveAttribute('data-slot', 'button');
  });

  it('selects the provider on click', async () => {
    const onSelect = vi.fn();
    const { user } = setup({}, onSelect);

    await user.click(await screen.findByRole('button', { name: /Continue with Microsoft/ }));

    expect(onSelect).toHaveBeenCalledWith('entra');
  });
});
