import {
  buildCustomEmail,
  buildPasswordResetEmail,
  buildVerificationEmail,
} from './mail.template';

const url = 'https://app.example.com/verify?token=a&b=1';

describe('mail templates', () => {
  it('builds the branded verification email', () => {
    const mail = buildVerificationEmail({
      to: 'ada@example.com',
      userName: 'Ada',
      brandName: 'Acme',
      url,
    });

    expect(mail).toMatchObject({
      to: 'ada@example.com',
      subject: 'Verify your email for Acme',
    });
    expect(mail.text).toContain(`Verify email: ${url}`);
    expect(mail.html).toContain('Acme');
    expect(mail.html).toContain('Verify email');
    expect(mail.html).toContain(
      'https://app.example.com/verify?token=a&amp;b=1',
    );
    expect(mail.html).toContain('expires in 24 hours');
  });

  it('builds the branded password reset email', () => {
    const mail = buildPasswordResetEmail({
      to: 'ada@example.com',
      userName: 'Ada',
      brandName: 'Acme',
      url,
    });

    expect(mail.subject).toBe('Reset your password for Acme');
    expect(mail.text).toContain(`Reset password: ${url}`);
    expect(mail.html).toContain('Reset password');
    expect(mail.html).toContain('expires in 1 hour');
  });

  it('escapes user and brand text in the HTML body', () => {
    const mail = buildVerificationEmail({
      to: 'ada@example.com',
      userName: '<script>alert(1)</script>',
      brandName: 'Acme <img src=x>',
      url: 'https://app.example.com/verify?token="x"',
    });

    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<img src=x>');
    expect(mail.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(mail.html).toContain('Acme &lt;img src=x&gt;');
    expect(mail.html).toContain('token=&quot;x&quot;');
  });

  it('falls back to OASM when the brand name is blank', () => {
    const mail = buildPasswordResetEmail({
      to: 'ada@example.com',
      userName: 'Ada',
      brandName: '   ',
      url,
    });

    expect(mail.subject).toBe('Reset your password for OASM');
  });

  it('renders a custom template and escapes variable values in the HTML body', () => {
    const mail = buildCustomEmail({
      to: 'ada@example.com',
      subject: 'Hello {{name}}\nsecond line',
      body: '<p>Hi {{ name }},</p><p>{{missing}} stays</p>',
      variables: { name: '<b>Ada</b>' },
    });

    expect(mail.subject).toBe('Hello <b>Ada</b> second line');
    expect(mail.html).toContain('Hi &lt;b&gt;Ada&lt;/b&gt;');
    expect(mail.html).toContain('{{missing}} stays');
    expect(mail.text).toContain('Hi <b>Ada</b>');
    expect(mail.text).toContain('{{missing}} stays');
  });

  it('derives plain text from the custom HTML body', () => {
    const mail = buildCustomEmail({
      to: 'ada@example.com',
      subject: 'Notice',
      body: '<ul><li>One</li><li>Two &amp; three</li></ul>',
    });

    expect(mail.text).toContain('- One');
    expect(mail.text).toContain('- Two & three');
  });
});
