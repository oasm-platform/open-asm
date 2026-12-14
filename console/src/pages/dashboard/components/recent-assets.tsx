import { NewBadge } from '@/components/common/new-badge';
import { fromNow } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import { RecentAssetsSkeleton } from './dashboard-skeleton';
import { useAssetsControllerGetHostAssets } from '@/services/apis/gen/queries';
import { ChevronRight, Clock } from 'lucide-react';
import { useNavigate } from '@tanstack/react-router';
import { hostAssetsSearch } from '@/pages/dashboard/dashboard-links';


const RecentAssets = () => {
  const t = useT();
  const navigate = useNavigate();
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  const { data, isLoading, error } = useAssetsControllerGetHostAssets(
    {
      page: 1,
      limit: 10,
      sortBy: 'createdAt',
      sortOrder: 'DESC',
    },
    {
      query: {
        queryKey: ['recent-hosts', selectedWorkspaceId],
      },
    },
  );

  const recentHosts = data?.data ?? [];

  if (isLoading) return <RecentAssetsSkeleton />;

  if (error || !data) {
    return (
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-5 w-5 text-primary" />
            {t('dashboard.recentAssets.title')}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex h-full items-center justify-center text-sm text-destructive">
          {t('dashboard.tls.loadFailed')}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="flex h-full flex-col overflow-hidden">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Clock className="h-5 w-5 text-primary" />
          {t('dashboard.recentAssets.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="min-h-0 flex-1">
        {recentHosts.length === 0 ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            {t('dashboard.recentAssets.empty')}
          </div>
        ) : (
          <div className="min-h-0 h-full space-y-0.5 overflow-y-auto pr-1">
            {recentHosts.map((host) => (
              <button
                key={host.id}
                className="group flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted/50"
                onClick={() => navigate({ to: '/assets', search: hostAssetsSearch(host.host) })}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm">{host.host}</span>
                  <NewBadge
                    isNew={host.isNew}
                    title={t('assets.newBadge.title')}
                  />
                </span>
                <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  {fromNow(host.createdAt)}
                  <ChevronRight className="h-3.5 w-3.5 opacity-0 transition-opacity group-hover:opacity-100" />
                </span>
              </button>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
};

export default RecentAssets;
