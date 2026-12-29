import { AUTH_INSTANCE_KEY } from '@/common/constants/app.constants';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { decrypt } from '@/common/utils/encryption.util';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import type { Auth } from 'better-auth';
import { createTransport } from 'nodemailer';
import { SystemConfigsService } from './system-configs.service';
import { InvalidInputError } from '@/common/errors/domain.errors';
import {
  buildAuthEmailVariables,
  EmailTemplateEvent,
  sampleEmailTemplateVariables,
} from './email-template.events';
import {
  buildCustomEmail,
  buildPasswordResetEmail,
  buildVerificationEmail,
} from './mail.template';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Sends mail through the server an admin set up in system settings
 * (`settings.mailServer`). The settings are read on every send, so a change
 * applies at once. Also gives better-auth its verification-email and
 * password-reset senders.
 */
@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger(MailService.name);

  constructor(
    private readonly systemConfigsService: SystemConfigsService,
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
  ) {}

  onModuleInit() {
    // Set on the object auth.ts declares: better-auth shares it and reads the
    // sender on every call. Only HTTP calls carry a request, so server-side
    // sign-ups (the first-admin bootstrap) get no email.
    const { emailVerification, emailAndPassword } = this.auth.options;
    // A single sign-on user signs in through the provider, never with this
    // address, so a new SSO account gets no link either.
    if (emailVerification) {
      emailVerification.sendVerificationEmail = ({ user, url }, request) =>
        request && !new URL(request.url).pathname.includes('/oauth2/callback/')
          ? this.sendAuthEmail(
              user,
              'verification',
              EmailTemplateEvent.VERIFICATION,
              url,
              (brandName) =>
                buildVerificationEmail({
                  to: user.email,
                  userName: user.name,
                  brandName,
                  url,
                }),
            )
          : Promise.resolve();
    }
    if (emailAndPassword) {
      emailAndPassword.sendResetPassword = ({ user, url }) =>
        this.sendAuthEmail(
          user,
          'password reset',
          EmailTemplateEvent.PASSWORD_RESET,
          url,
          (brandName) =>
            buildPasswordResetEmail({
              to: user.email,
              userName: user.name,
              brandName,
              url,
            }),
        );
    }
  }

  /** Sends one message; throws when the mail server is off or refuses it */
  async send(message: MailMessage): Promise<void> {
    const server = await this.systemConfigsService.getMailServer();
    if (!server.enabled) throw new Error('The mail server is turned off');

    const transport = createTransport({
      host: server.host,
      port: server.port,
      secure: server.secure,
      auth: server.username
        ? {
            user: server.username,
            pass: server.password ? decrypt(server.password) : '',
          }
        : undefined,
      // Fail fast on a wrong host instead of nodemailer's two-minute default
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    const fromName =
      server.fromName || (await this.systemConfigsService.getConfig()).name;

    await transport.sendMail({
      from: { name: fromName, address: server.fromEmail },
      ...message,
    });
  }

  /** Sends a test message; a failure becomes a 400 with the server's reason */
  async sendTest(to: string): Promise<DefaultMessageResponseDto> {
    const { name } = await this.systemConfigsService.getConfig();
    try {
      await this.send({
        to,
        subject: `Test email from ${name}`,
        text: `Your mail server is set up correctly. ${name} can send email.`,
      });
    } catch (error) {
      throw new InvalidInputError(
        `Test email failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    return { message: 'Test email sent' };
  }

  /** Sends a draft custom template with sample event values; failures are 400 */
  async sendTemplateTest(input: {
    event: EmailTemplateEvent;
    to: string;
    subject: string;
    body: string;
  }): Promise<DefaultMessageResponseDto> {
    try {
      await this.send(
        buildCustomEmail({
          to: input.to,
          subject: input.subject,
          body: input.body,
          variables: sampleEmailTemplateVariables(input.event),
        }),
      );
    } catch (error) {
      throw new InvalidInputError(
        `Test email failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    return { message: 'Test email sent' };
  }

  /**
   * Logged, not thrown: the account exists either way, and the sign-in page
   * offers to send the link again. A reset request also stays a generic
   * success whether or not the mail server accepts it.
   */
  private async sendAuthEmail(
    user: { id: string; name: string; email: string },
    kind: 'verification' | 'password reset',
    event: EmailTemplateEvent,
    url: string,
    buildFallback: (brandName: string) => MailMessage,
  ): Promise<void> {
    try {
      const [{ name }, templates] = await Promise.all([
        this.systemConfigsService.getConfig(),
        this.systemConfigsService.getEmailTemplates(),
      ]);
      const template = templates.find((item) => item.event === event);
      await this.send(
        template
          ? buildCustomEmail({
              to: user.email,
              subject: template.subject,
              body: template.body,
              variables: buildAuthEmailVariables(event, {
                brandName: name,
                userName: user.name,
                userEmail: user.email,
                url,
              }),
            })
          : buildFallback(name),
      );
    } catch (error) {
      this.logger.error(
        `Failed to send the ${kind} email for user ${user.id}`,
        error instanceof Error ? error.stack : error,
      );
    }
  }
}
