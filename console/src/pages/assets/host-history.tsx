import Page from '@/components/common/page';
import { useT } from '@/lib/i18n-dictionary';
import { getRouteApi } from '@tanstack/react-router';
import { AssetHistory } from './components/asset-history';

const routeApi = getRouteApi('/_authed/assets/hosts/$id');

/** The timeline of one host; also reachable for a host without services. */
export default function HostHistory() {
  const t = useT();
  const { id } = routeApi.useParams();
  const { host } = routeApi.useSearch();
  const title = host ?? t('shell.route.hostHistory');
  return (
    <Page permission="asset.read" title={title} documentTitle={title}>
      <AssetHistory key={id} assetId={id} />
    </Page>
  );
}
