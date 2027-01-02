import type { Auth } from 'better-auth';
import type { SystemConfigsService } from '../admin/system-configs/system-configs.service';
import { AuthMailer } from './auth-mailer';
import type { TransactionalMailService } from './transactional-mail.service';
import { ResetPasswordTemplate } from './templates/reset-password';
import { VerifyEmailTemplate } from './templates/verify-email';

jest.mock('react-email', () => ({
  render: jest.fn(),
}));

type VerificationSender = (
  data: {
    user: {
      id: string;
      name: string;
      email: string;
      language?: string;
      role?: string;
    };
    url: string;
  },
  request?: Request,
) => Promise<void>;

type ResetPasswordSender = (
  data: {
    user: {
      id: string;
      name: string;
      email: string;
      language?: string;
      role?: string;
    };
    url: string;
  },
  request?: Request,
) => Promise<void>;

const user = {
  id: 'user-1',
  name: 'Ada',
  email: 'ada@example.com',
  language: 'vi',
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('AuthMailer', () => {
  let transactional: { send: jest.Mock };
  let accounts: { providerId: string; password?: string }[];
  let emailVerification: { sendVerificationEmail?: VerificationSender };
  let emailAndPassword: { sendResetPassword?: ResetPasswordSender };
  let mailer: AuthMailer;

  beforeEach(() => {
    transactional = { send: jest.fn().mockResolvedValue(undefined) };
    accounts = [{ providerId: 'credential', password: 'hash' }];
    emailVerification = {};
    emailAndPassword = {};
    const auth = {
      options: { emailVerification, emailAndPassword },
      $context: Promise.resolve({
        internalAdapter: {
          findAccounts: jest.fn().mockImplementation(() =>
            Promise.resolve(accounts),
          ),
        },
      }),
    } as unknown as Auth;
    const configs = {
      getConfig: jest.fn().mockResolvedValue({ name: 'OASM' }),
    } as unknown as SystemConfigsService;
    mailer = new AuthMailer(
      auth,
      transactional as unknown as TransactionalMailService,
      configs,
    );
    mailer.onModuleInit();
  });

  describe('verification email', () => {
    const sender = () => emailVerification.sendVerificationEmail as VerificationSender;

    it('sends the verification template for an HTTP sign-up', async () => {
      await sender()(
        { user, url: 'https://app.example.com/verify?token=t' },
        new Request('https://app.example.com/api/auth/sign-up/email'),
      );
      await flush();

      expect(transactional.send).toHaveBeenCalledWith(VerifyEmailTemplate, {
        to: 'ada@example.com',
        lang: 'vi',
        props: {
          brandName: 'OASM',
          userName: 'Ada',
          url: 'https://app.example.com/verify?token=t',
        },
      });
    });

    it('sends nothing for a server-side sign-up', async () => {
      await sender()({ user, url: 'https://app.example.com/verify?token=t' });
      await flush();

      expect(transactional.send).not.toHaveBeenCalled();
    });

    it('sends nothing for an SSO callback', async () => {
      await sender()(
        { user, url: 'https://app.example.com/verify?token=t' },
        new Request('https://app.example.com/api/auth/oauth2/callback/google'),
      );
      await flush();

      expect(transactional.send).not.toHaveBeenCalled();
    });

    it('does not fail sign-up when sending fails', async () => {
      transactional.send.mockRejectedValue(new Error('SMTP refused'));

      await expect(
        sender()(
          { user, url: 'https://app.example.com/verify?token=t' },
          new Request('https://app.example.com'),
        ),
      ).resolves.toBeUndefined();
      await flush();
    });
  });

  describe('missing BASE_URL', () => {
    const nodeEnv = process.env.NODE_ENV;
    const baseUrl = process.env.BASE_URL;

    afterEach(() => {
      process.env.NODE_ENV = nodeEnv;
      if (baseUrl === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = baseUrl;
    });

    it('refuses verification and reset mail outside local env', async () => {
      process.env.NODE_ENV = 'production';
      process.env.BASE_URL = '';

      await emailVerification.sendVerificationEmail?.(
        { user, url: 'http://evil.example/verify?token=t' },
        new Request('http://evil.example/api/auth/sign-up/email'),
      );
      const reset = emailAndPassword.sendResetPassword?.(
        { user, url: 'http://evil.example/reset?token=t' },
        new Request('http://evil.example/api/auth/request-password-reset'),
      );
      await reset;
      await flush();

      expect(transactional.send).not.toHaveBeenCalled();
    });

    it('sends outside local env when BASE_URL is set', async () => {
      process.env.NODE_ENV = 'production';
      process.env.BASE_URL = 'https://app.example.com';

      await emailVerification.sendVerificationEmail?.(
        { user, url: 'https://app.example.com/verify?token=t' },
        new Request('https://app.example.com/api/auth/sign-up/email'),
      );
      const reset = emailAndPassword.sendResetPassword?.(
        { user, url: 'https://app.example.com/reset?token=t' },
        new Request('https://app.example.com/api/auth/request-password-reset'),
      );
      await reset;
      await flush();

      expect(transactional.send).toHaveBeenCalledTimes(2);
    });
  });

  describe('password reset email', () => {
    const sender = () => emailAndPassword.sendResetPassword as ResetPasswordSender;

    it('sends the reset template for an HTTP request with a credential account', async () => {
      await sender()(
        { user, url: 'https://app.example.com/reset?token=t' },
        new Request('https://app.example.com'),
      );
      await flush();

      expect(transactional.send).toHaveBeenCalledWith(ResetPasswordTemplate, {
        to: 'ada@example.com',
        lang: 'vi',
        props: {
          brandName: 'OASM',
          userName: 'Ada',
          url: 'https://app.example.com/reset?token=t',
        },
      });
    });

    it('does not wait for the mail send', async () => {
      transactional.send.mockImplementation(
        () => new Promise<void>(() => undefined),
      );

      await expect(
        sender()(
          { user, url: 'https://app.example.com/reset?token=t' },
          new Request('https://app.example.com'),
        ),
      ).resolves.toBeUndefined();
    });

    it('sends nothing without an HTTP request', async () => {
      await sender()({ user, url: 'https://app.example.com/reset?token=t' });
      await flush();

      expect(transactional.send).not.toHaveBeenCalled();
    });

    it('sends nothing for an account without a credential login', async () => {
      accounts = [{ providerId: 'google' }];

      await sender()(
        { user, url: 'https://app.example.com/reset?token=t' },
        new Request('https://app.example.com'),
      );
      await flush();

      expect(transactional.send).not.toHaveBeenCalled();
    });

    it('sends nothing to the bot user', async () => {
      await sender()(
        { user: { ...user, role: 'bot' }, url: 'https://app.example.com/reset?token=t' },
        new Request('https://app.example.com'),
      );
      await flush();

      expect(transactional.send).not.toHaveBeenCalled();
    });

    it('does not fail the request when sending fails', async () => {
      transactional.send.mockRejectedValue(new Error('SMTP refused'));

      await expect(
        sender()(
          { user, url: 'https://app.example.com/reset?token=t' },
          new Request('https://app.example.com'),
        ),
      ).resolves.toBeUndefined();
      await flush();
    });
  });
});
