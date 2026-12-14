import { useT } from '@/lib/i18n-dictionary';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { TlsStatisticsSkeleton } from './dashboard-skeleton';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import { useStatisticControllerGetTlsStatistics } from '@/services/apis/gen/queries';
import { useNavigate } from '@tanstack/react-router';
import { tlsBucketWindows, tlsExpirySearch, type TlsExpiryWindow } from '@/pages/dashboard/dashboard-links';

const TlsStatistics = () => {
  const t = useT();
  const navigate = useNavigate();
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  const { data, isLoading, error } = useStatisticControllerGetTlsStatistics({
    query: {
      queryKey: ['tls-statistics', selectedWorkspaceId],
    },
  });

  // The certificate expiry window (the TLS tab's own date range, not the `created` filter).
  const handleNavigate = (window: TlsExpiryWindow) => {
    void navigate({ to: '/assets', search: tlsExpirySearch(window) });
  };

  if (isLoading) return <TlsStatisticsSkeleton />;

  if (error || !data) {
    return (
      <Card className="h-full">
        <CardHeader>
          <CardTitle>{t('dashboard.tls.title')}</CardTitle>
        </CardHeader>
        <CardContent className="text-destructive">{t('dashboard.tls.loadFailed')}</CardContent>
      </Card>
    );
  }

  // The links open the same buckets the counts were made over: non-overlapping day windows (see tlsBucketWindows).
  const windows = tlsBucketWindows(new Date());

  // Expiry buckets split every certificate once; "new" overlaps them, so it
  // is shown beside the bar rather than as a segment of it.
  const items = [
    { label: t('dashboard.tls.expired'), value: data.alreadyExpired, color: 'bg-red-400', window: windows.expired },
    { label: t('dashboard.tls.expiresMonth'), value: data.expireInAMonth, color: 'bg-orange-300', window: windows.month },
    { label: t('dashboard.tls.expires3Months'), value: data.expireIn3Months, color: 'bg-yellow-300', window: windows.threeMonths },
    { label: t('dashboard.tls.valid'), value: data.wontExpireAnytimeSoon, color: 'bg-green-300', window: windows.valid },
  ];

  const total = items.reduce((sum, item) => sum + item.value, 0);

  return (
    <Card className="h-full">
      <CardHeader className="flex flex-row items-baseline justify-between space-y-0">
        <CardTitle>{t('dashboard.tls.title')}</CardTitle>
        {data.newCertificatesDiscovered > 0 && (
          <span className="text-xs text-muted-foreground">
            {t('dashboard.tls.newCertificates', { count: data.newCertificatesDiscovered })}
          </span>
        )}
      </CardHeader>
      <CardContent>
        {/* Progress bar */}
        <div className="flex h-4 w-full overflow-hidden rounded-full mb-6 bg-muted">
          {items.map((item) => (
            <div
              key={item.label}
              className={item.color}
              style={{ width: `${total ? (item.value / total) * 100 : 0}%` }}
            />
          ))}
        </div>

        {/* Stats list */}
        <div className="space-y-1">
          {items.map((item) => (
            <button
              key={item.label}
              className="flex items-center gap-3 w-full cursor-pointer hover:bg-muted/50 p-1.5 rounded transition-colors text-left"
              onClick={() => handleNavigate(item.window)}
            >
              <span className="text-base font-bold w-12">{item.value >= 1000 ? `${(item.value / 1000).toFixed(1)}K` : item.value}</span>
              <div className={`h-2.5 w-2.5 rounded-full shrink-0 ${item.color}`} />
              <span className="text-sm text-muted-foreground">{item.label}</span>
            </button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
};

export default TlsStatistics;
