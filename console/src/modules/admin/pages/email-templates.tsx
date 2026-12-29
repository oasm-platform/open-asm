import Page from '@/components/common/page';
import { useT } from '@/lib/i18n-dictionary';
import EmailTemplatesSettings from '../components/email-templates-settings';

export default function EmailTemplates() {
  const t = useT();
  return (
    <Page
      title={t('admin.emailTemplates.title')}
      description={t('admin.emailTemplates.description')}
    >
      <div className="w-full max-w-7xl">
        <EmailTemplatesSettings />
      </div>
    </Page>
  );
}
