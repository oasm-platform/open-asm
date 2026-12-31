import type { ReactElement } from 'react';
import type { EmailTemplate, EmailTemplateProps } from './template.types';
import { EmailButton } from './shared/email-button';
import { EmailContent } from './shared/email-content';
import { EmailFallbackLink } from './shared/email-fallback-link';
import { EmailLayout } from './shared/email-layout';

export interface ResetPasswordProps {
  brandName: string;
  userName: string;
  url: string;
}

export const ResetPasswordTemplate: EmailTemplate<ResetPasswordProps> = {
  id: 'password_reset',
  subject: ({ t, brandName }) => t('subject', { brandName }),
  Component: ({ t, lang, brandName, userName, url }): ReactElement => (
    <EmailLayout
      lang={lang}
      brandName={brandName}
      preview={t('message', { brandName })}
      heading={t('heading')}
      footer={t('footer', { brandName })}
    >
      <EmailContent
        greeting={t('greeting', { userName })}
        message={t('message', { brandName })}
        note={t('note')}
      />
      <EmailButton href={url}>{t('action')}</EmailButton>
      <EmailFallbackLink label={t('fallback')} url={url} />
    </EmailLayout>
  ),
};

export type ResetPasswordTemplateProps = ResetPasswordProps & EmailTemplateProps;
