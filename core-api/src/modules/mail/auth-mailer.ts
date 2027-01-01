import { isLocalEnv } from '@/common/config/runtime-env';
import { AUTH_INSTANCE_KEY } from '@/common/constants/app.constants';
import { Role } from '@/common/enums/enum';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Auth } from 'better-auth';
import { SystemConfigsService } from '../admin/system-configs/system-configs.service';
import { TransactionalMailService } from './transactional-mail.service';
import { ResetPasswordTemplate } from './templates/reset-password';
import { VerifyEmailTemplate } from './templates/verify-email';
import type { EmailTemplate } from './templates/template.types';

interface MailUser {
  id: string;
  name: string;
  email: string;
  language?: string | null;
  role?: string;
}

@Injectable()
export class AuthMailer implements OnModuleInit {
  private readonly logger = new Logger(AuthMailer.name);

  constructor(
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
    private readonly transactional: TransactionalMailService,
    private readonly systemConfigs: SystemConfigsService,
  ) {}

  onModuleInit(): void {
    const { emailVerification, emailAndPassword } = this.auth.options;
    if (emailVerification) {
      // A verification link is only sent for an HTTP sign-up; server-side
      // sign-ups and SSO callbacks never get one.
      emailVerification.sendVerificationEmail = ({ user, url }, request) => {
        // Awaited like before: callers and tests expect the link to have been
        // handed to SMTP by the time sign-up answers. `send` swallows errors.
        if (
          request &&
          !new URL(request.url).pathname.includes('/oauth2/callback/')
        ) {
          return this.send(VerifyEmailTemplate, user, url, 'verification');
        }
        return Promise.resolve();
      };
    }
    if (emailAndPassword) {
      // Password resets are only sent for HTTP requests; the sender returns
      // right away so the request never waits on SMTP.
      emailAndPassword.sendResetPassword = ({ user, url }, request) => {
        if (request) {
          void this.sendPasswordReset(user, url);
        }
        return Promise.resolve();
      };
    }
  }

  private async sendPasswordReset(user: MailUser, url: string): Promise<void> {
    try {
      if (user.role === Role.BOT) return;
      const authContext = await this.auth.$context;
      const accounts =
        await authContext.internalAdapter.findAccounts(user.id);
      const hasCredential = accounts.some(
        (account) => account.providerId === 'credential' && !!account.password,
      );
      if (!hasCredential) return;
    } catch (error) {
      this.logError(user, 'password reset eligibility check', error);
      return;
    }
    await this.send(ResetPasswordTemplate, user, url, 'password reset');
  }

  private async send<P extends { brandName: string; userName: string; url: string }>(
    template: EmailTemplate<P>,
    user: MailUser,
    url: string,
    kind: string,
  ): Promise<void> {
    if (!isLocalEnv() && !process.env.BASE_URL?.trim()) {
      this.logger.error(
        `Refusing to send the ${kind} email for user ${user.id}: BASE_URL is not set, so auth links would use the request Host. Set BASE_URL to the public console URL.`,
      );
      return;
    }
    try {
      const brandName =
        (await this.systemConfigs.getConfig()).name?.trim() || 'OASM';
      await this.transactional.send(template, {
        to: user.email,
        lang: user.language || 'en',
        props: {
          brandName,
          userName: user.name,
          url,
        } as P,
      });
    } catch (error) {
      this.logError(user, kind, error);
    }
  }

  private logError(user: MailUser, kind: string, error: unknown): void {
    this.logger.error(
      `Failed to send the ${kind} email for user ${user.id}`,
      error instanceof Error ? error.stack : error,
    );
  }
}
