import type { I18nService } from 'nestjs-i18n';
import type { MailService } from '../admin/system-configs/mail.service';
import { TransactionalMailService } from './transactional-mail.service';
import { ResetPasswordTemplate } from './templates/reset-password';
import { VerifyEmailTemplate } from './templates/verify-email';

jest.mock('react-email', () => ({
  render: jest.fn((_element: unknown, options?: { plainText?: boolean }) =>
    Promise.resolve(
      options?.plainText ? 'plain text body' : '<html>rendered body</html>',
    ),
  ),
}));

function makeService() {
  const i18n = {
    translate: jest.fn((key: string, options?: { args?: Record<string, string> }) => {
      const args = options?.args ?? {};
      return `${key}:${JSON.stringify(args)}`;
    }),
  } as unknown as I18nService;
  const mail = { send: jest.fn().mockResolvedValue(undefined) } as unknown as MailService;
  return { service: new TransactionalMailService(mail, i18n), i18n, mail };
}

describe('TransactionalMailService', () => {
  it('renders localized subject, HTML and plain text for a template', async () => {
    const { service, i18n } = makeService();

    const message = await service.render(VerifyEmailTemplate, {
      to: 'user@example.com',
      lang: 'vi',
      props: {
        brandName: 'OASM',
        userName: 'Minh',
        url: 'https://example.com/verify?token=abc',
      },
    });

    expect(message.subject).toContain('mail.verification.subject');
    expect(message.subject).toContain('"brandName":"OASM"');
    expect(message.html).toBe('<html>rendered body</html>');
    expect(message.text).toBe('plain text body');
    expect(i18n.translate).toHaveBeenCalledWith(
      'mail.verification.subject',
      expect.objectContaining({ lang: 'vi', args: { brandName: 'OASM' } }),
    );
  });

  it('falls back to English when no language is set', async () => {
    const { service, i18n } = makeService();

    await service.render(ResetPasswordTemplate, {
      to: 'user@example.com',
      props: {
        brandName: 'OASM',
        userName: 'Minh',
        url: 'https://example.com/reset?token=abc',
      },
    });

    expect(i18n.translate).toHaveBeenCalledWith(
      'mail.password_reset.subject',
      expect.objectContaining({ lang: 'en' }),
    );
  });

  it('sends the rendered message through MailService', async () => {
    const { service, mail } = makeService();

    await service.send(VerifyEmailTemplate, {
      to: 'user@example.com',
      lang: 'vi',
      props: {
        brandName: 'OASM',
        userName: 'Minh',
        url: 'https://example.com/verify?token=abc',
      },
    });

    expect(mail.send).toHaveBeenCalledWith({
      to: 'user@example.com',
      subject: expect.stringContaining('mail.verification.subject') as string,
      html: '<html>rendered body</html>',
      text: 'plain text body',
    });
  });
});
