import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { decrypt } from '@/common/utils/encryption.util';
import { Injectable } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import { SystemConfigsService } from './system-configs.service';
import { InvalidInputError } from '@/common/errors/domain.errors';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Sends mail through the server an admin set up in system settings
 * (`settings.mailServer`). The settings are read on every send, so a change
 * applies at once.
 */
@Injectable()
export class MailService {
  constructor(private readonly systemConfigsService: SystemConfigsService) {}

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
}
