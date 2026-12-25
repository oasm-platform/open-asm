import Page from '@/components/common/page';
import EnrichmentSettings from '../components/enrichment-settings';
import { useT } from '@/lib/i18n-dictionary';

export default function Enrichment() {
  const t = useT();
  return (
    <Page
      title={t('admin.enrichment.title')}
      description={t('admin.enrichment.description')}
    >
      <div className="w-full max-w-3xl">
        <EnrichmentSettings />
      </div>
    </Page>
  );
}
