import Page from '@/components/common/page';
import { usePermission } from '@/hooks/usePermission';
import { useT } from '@/lib/i18n-dictionary';
import { getRouteApi } from '@tanstack/react-router';
import { AssetHistory } from './components/asset-history';
import { HISTORY_PERMISSIONS } from './history-permissions';

const routeApi = getRouteApi('/_authed/assets/hosts/$id');

/** The timeline of one host; also reachable for a host without services. */
export default function HostHistory() {
  const t = useT();
  const { hasPermission } = usePermission();
  const missing = HISTORY_PERMISSIONS.find((permission) => !hasPermission(permission));
  const { id } = routeApi.useParams();
  const { host } = routeApi.useSearch();
  const title = host ?? t('shell.route.hostHistory');
  return (
    <Page permission={missing ?? HISTORY_PERMISSIONS[0]} title={title} documentTitle={title}>
      <AssetHistory key={id} assetId={id} />
    </Page>
  );
}
