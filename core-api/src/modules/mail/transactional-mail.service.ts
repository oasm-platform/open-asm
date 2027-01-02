import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { I18nService } from 'nestjs-i18n';
import { Injectable } from '@nestjs/common';
import { MailService } from '../admin/system-configs/mail.service';
import { renderEmail, type RenderedEmail } from './templates/render';
import type { EmailTemplate, Translate } from './templates/template.types';

// Same folders nestjs-i18n loads, so the email's lang attribute matches the
// language the strings were actually translated into.
const SUPPORTED_LANGUAGES = new Set(
  readdirSync(join(__dirname, '../../i18n'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name),
);

export interface TransactionalMailOptions<P extends object> {
  to: string;
  lang?: string;
  props: P;
}

@Injectable()
export class TransactionalMailService {
  constructor(
    private readonly mail: MailService,
    private readonly i18n: I18nService,
  ) {}

  render<P extends object>(
    template: EmailTemplate<P>,
    options: TransactionalMailOptions<P>,
  ): Promise<RenderedEmail> {
    const lang =
      options.lang && SUPPORTED_LANGUAGES.has(options.lang) ? options.lang : 'en';
    const t: Translate = (key, args) =>
      String(
        this.i18n.translate(`mail.${template.id}.${key}`, {
          lang,
          args,
        }),
      );
    return renderEmail(template, {
      ...options.props,
      t,
      lang,
    });
  }

  async send<P extends object>(
    template: EmailTemplate<P>,
    options: TransactionalMailOptions<P>,
  ): Promise<void> {
    const rendered = await this.render(template, options);
    await this.mail.send({ to: options.to, ...rendered });
  }
}
