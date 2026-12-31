import { renderEmail } from './render';
import { VerifyEmailTemplate } from './verify-email';

describe('renderEmail', () => {
  it('renders real react-email HTML and text with the message language', async () => {
    const out = await renderEmail(VerifyEmailTemplate, {
      brandName: 'OASM',
      userName: 'Ada',
      url: 'https://example.com/verify?token=t',
      lang: 'vi',
      t: (key) => key,
    });
    expect(out.html).toContain('lang="vi"');
    expect(out.text).toContain('https://example.com/verify?token=t');
  });
});
