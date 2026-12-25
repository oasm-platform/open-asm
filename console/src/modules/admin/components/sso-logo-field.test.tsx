import { renderWithProviders, screen, waitFor } from '@/test/utils';
import { fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SsoLogoField } from './sso-logo-field';

const presign = vi.fn();
const confirm = vi.fn();
const upload = vi.fn();
const toastError = vi.fn();

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  useSsoProvidersControllerPresignLogo: () => ({ mutateAsync: presign }),
  useSsoProvidersControllerConfirmLogo: () => ({ mutateAsync: confirm }),
}));
vi.mock('@/services/storage', () => ({
  uploadToPresignedUrl: (...args: unknown[]) => upload(...args),
}));
vi.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => toastError(...args) },
}));

const PATH = 'system/sso-logo-0b0c5f6e-1d0e-4a54-8f4e-9a3a6a9d2f10.png';

const setup = (onChange = vi.fn(), value = '') =>
  renderWithProviders(
    <SsoLogoField
      fieldKey="logoPath"
      prop={{ type: 'string', title: 'Logo' }}
      value={value}
      onChange={onChange}
    />,
  );

const fileInput = () => screen.getByLabelText('Logo') as HTMLInputElement;

describe('SsoLogoField', () => {
  beforeEach(() => {
    presign.mockReset();
    confirm.mockReset();
    upload.mockReset();
    toastError.mockReset();
  });

  it('only accepts raster images in the file picker', async () => {
    setup();
    expect((await screen.findByLabelText('Logo')).getAttribute('accept')).toBe(
      'image/png,image/jpeg,image/gif,image/webp',
    );
  });

  it('uploads: presign without a content type, PUT the bytes, confirm, then set the path', async () => {
    presign.mockResolvedValue({
      uploadUrl: 'https://s3.example/put',
      key: 'sso-logo-1.png',
    });
    upload.mockResolvedValue(undefined);
    confirm.mockResolvedValue({
      path: PATH,
      url: 'https://cdn.example/logo.png',
    });
    const onChange = vi.fn();
    const { user } = setup(onChange);
    await screen.findByLabelText('Logo');

    const file = new File(['png-bytes'], 'logo.PNG', { type: 'image/png' });
    await user.upload(fileInput(), file);

    await waitFor(() => expect(onChange).toHaveBeenCalledWith(PATH));
    expect(presign).toHaveBeenCalledWith({ data: { fileName: 'logo.PNG' } });
    expect(upload).toHaveBeenCalledWith(
      'https://s3.example/put',
      file,
      'image/png',
    );
    expect(confirm).toHaveBeenCalledWith({ data: { key: 'sso-logo-1.png' } });
  });

  it('refuses an svg before any request', async () => {
    const onChange = vi.fn();
    setup(onChange);
    await screen.findByLabelText('Logo');

    // fireEvent: user.upload would drop a file the accept list excludes
    fireEvent.change(fileInput(), {
      target: {
        files: [new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })],
      },
    });

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'Unsupported file type. Use PNG, JPG, GIF or WEBP.',
      ),
    );
    expect(presign).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses a file whose type contradicts its extension', async () => {
    setup();
    await screen.findByLabelText('Logo');

    fireEvent.change(fileInput(), {
      target: {
        files: [new File(['x'], 'logo.png', { type: 'image/svg+xml' })],
      },
    });

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(presign).not.toHaveBeenCalled();
  });

  it('removes the logo with an empty value', async () => {
    const onChange = vi.fn();
    const { user } = setup(onChange, PATH);

    await user.click(await screen.findByRole('button', { name: 'Remove' }));

    expect(onChange).toHaveBeenCalledWith('');
  });
});
