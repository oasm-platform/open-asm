import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { Label } from '@/components/ui/label';
import { SeverityBadge } from '@/components/ui/severity-badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { formatDate } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  AssetHistoryCategory,
  type AssetHistoryChangeDto,
  type AssetHistoryEventDto,
  AssetHistoryField,
  type AssetHistoryGoneReason,
  AssetHistoryKind,
  useAssetsControllerGetAssetHistoryInfinite,
} from '@/services/apis/gen/queries';
import { Link } from '@tanstack/react-router';
import {
  ArrowRight,
  Bug,
  CircleDot,
  FileBadge,
  Globe,
  Loader2,
  type LucideIcon,
  MapPin,
  Network,
  Server,
} from 'lucide-react';
import { useState } from 'react';
import { ISSUE_STATUS_LABELS, type IssueStatus } from '../../issues/issue-utils';

const EVENTS_PER_PAGE = 50;

const ICONS: Record<AssetHistoryCategory, LucideIcon> = {
  host: Server,
  port: Network,
  website: Globe,
  certificate: FileBadge,
  ip: MapPin,
  vulnerability: Bug,
  issue: CircleDot,
};

const FILTERS: Array<{ value?: AssetHistoryCategory; labelKey: string }> = [
  { labelKey: 'assets.history.category.all' },
  { value: AssetHistoryCategory.port, labelKey: 'assets.history.category.port' },
  { value: AssetHistoryCategory.website, labelKey: 'assets.history.category.website' },
  { value: AssetHistoryCategory.certificate, labelKey: 'assets.history.category.certificate' },
  { value: AssetHistoryCategory.ip, labelKey: 'assets.history.category.ip' },
  { value: AssetHistoryCategory.vulnerability, labelKey: 'assets.history.category.vulnerability' },
  { value: AssetHistoryCategory.issue, labelKey: 'assets.history.category.issue' },
];

const GOOD = 'text-green-600 dark:text-green-400';
const BAD = 'text-red-600 dark:text-red-400';
const WARN = 'text-amber-600 dark:text-amber-400';

const KINDS: Record<AssetHistoryKind, { labelKey: string; className?: string }> = {
  host_discovered: { labelKey: 'assets.history.kind.hostDiscovered' },
  port_opened: { labelKey: 'assets.history.kind.portOpened', className: WARN },
  port_closed: { labelKey: 'assets.history.kind.portClosed' },
  no_open_ports: { labelKey: 'assets.history.kind.noOpenPorts', className: WARN },
  ports_back: { labelKey: 'assets.history.kind.portsBack' },
  website_found: { labelKey: 'assets.history.kind.websiteFound' },
  website_changed: { labelKey: 'assets.history.kind.websiteChanged' },
  website_down: { labelKey: 'assets.history.kind.websiteDown', className: WARN },
  website_up: { labelKey: 'assets.history.kind.websiteUp' },
  certificate_changed: { labelKey: 'assets.history.kind.certificateChanged' },
  ip_changed: { labelKey: 'assets.history.kind.ipChanged' },
  vulnerability_found: { labelKey: 'assets.history.kind.vulnerabilityFound', className: BAD },
  vulnerability_resurfaced: { labelKey: 'assets.history.kind.vulnerabilityResurfaced', className: BAD },
  vulnerability_gone: { labelKey: 'assets.history.kind.vulnerabilityGone', className: GOOD },
  vulnerability_fix_claimed: { labelKey: 'assets.history.kind.vulnerabilityFixClaimed' },
  vulnerability_dismissed: { labelKey: 'assets.history.kind.vulnerabilityDismissed' },
  vulnerability_reopened: { labelKey: 'assets.history.kind.vulnerabilityReopened' },
  vulnerability_risk_expired: { labelKey: 'assets.history.kind.vulnerabilityRiskExpired', className: WARN },
  issue_created: { labelKey: 'assets.history.kind.issueCreated' },
  issue_linked: { labelKey: 'assets.history.kind.issueLinked' },
  issue_status_changed: { labelKey: 'assets.history.kind.issueStatusChanged' },
};

const FIELDS: Record<AssetHistoryField, string> = {
  status_code: 'assets.history.field.statusCode',
  title: 'assets.history.field.title',
  web_server: 'assets.history.field.webServer',
  technology: 'assets.history.field.technology',
  issuer: 'assets.history.field.issuer',
  common_name: 'assets.history.field.commonName',
  valid_until: 'assets.history.field.validUntil',
  fingerprint: 'assets.history.field.fingerprint',
  ip: 'assets.history.field.ip',
  status: 'assets.history.field.status',
};

/** Events whose ports are the ones that are gone. */
const GONE_PORTS: AssetHistoryKind[] = [AssetHistoryKind.port_closed, AssetHistoryKind.no_open_ports];

/** The first certificate and address of a host are found, not changed. */
function labelOf(event: AssetHistoryEventDto): { labelKey: string; className?: string } {
  const first = event.changes.length > 0 && event.changes.every((change) => change.from === null);
  if (first && event.kind === AssetHistoryKind.certificate_changed) {
    return { labelKey: 'assets.history.kind.certificateFound' };
  }
  if (first && event.kind === AssetHistoryKind.ip_changed) {
    return { labelKey: 'assets.history.kind.ipFound' };
  }
  if (event.goneReason === 'port_closed' || event.goneReason === 'no_answer') {
    return { ...KINDS[event.kind], className: WARN };
  }
  return KINDS[event.kind];
}

const GONE_HINTS: Record<AssetHistoryGoneReason, string> = {
  host_answered: 'assets.history.hint.goneAnswered',
  port_closed: 'assets.history.hint.gonePortClosed',
  no_answer: 'assets.history.hint.goneNoAnswer',
  unknown: 'assets.history.hint.goneUnknown',
};

function hintKeyOf(event: AssetHistoryEventDto): string | null {
  if (event.kind === AssetHistoryKind.no_open_ports) return 'assets.history.hint.noOpenPorts';
  return event.goneReason ? GONE_HINTS[event.goneReason] : null;
}

function ChangeLine({ change, isNew }: { change: AssetHistoryChangeDto; isNew: boolean }) {
  const t = useT();
  const text = (value: string) => {
    if (change.field === AssetHistoryField.status) {
      return ISSUE_STATUS_LABELS[value as IssueStatus] ?? value;
    }
    return change.field === AssetHistoryField.fingerprint ? `${value.slice(0, 16)}…` : value;
  };
  return (
    <li className="flex flex-wrap items-baseline gap-x-2">
      <span className="text-muted-foreground">{t(FIELDS[change.field])}</span>
      {change.from !== null && (
        <span
          className={cn('break-all', change.to !== null && 'text-muted-foreground')}
          title={change.from}
        >
          {text(change.from)}
        </span>
      )}
      {change.from !== null && change.to !== null && (
        <ArrowRight aria-hidden className="size-3 self-center text-muted-foreground" />
      )}
      {change.to !== null ? (
        <span className="break-all font-medium" title={change.to}>
          {change.from === null && !isNew && '+ '}
          {text(change.to)}
        </span>
      ) : (
        <span className="text-muted-foreground">({t('assets.history.removed')})</span>
      )}
    </li>
  );
}

function HistoryRow({ event }: { event: AssetHistoryEventDto }) {
  const t = useT();
  const Icon = ICONS[event.category];
  const kind = labelOf(event);
  const hintKey = hintKeyOf(event);
  const { vulnerability, issue } = event;
  const isNew = event.changes.every((change) => change.from === null);
  return (
    <li className="relative flex gap-3 pb-5 last:pb-0">
      <span
        aria-hidden
        className="z-10 flex size-7 shrink-0 items-center justify-center rounded-full border bg-card"
      >
        <Icon className={cn('size-3.5', kind.className ?? 'text-muted-foreground')} />
      </span>
      <div className="min-w-0 flex-1 space-y-1 pt-1 text-sm">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn('font-medium', kind.className)}>{t(kind.labelKey)}</span>
          {event.ports.map((port) => (
            <Badge key={port} variant="outline" className={cn('font-mono text-xs', GONE_PORTS.includes(event.kind) && 'line-through')}>
              {port}
            </Badge>
          ))}
          <time
            dateTime={event.at}
            className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground"
          >
            {formatDate(event.at, 'HH:mm')}
          </time>
        </div>
        {vulnerability && (
          <div className="flex flex-wrap items-baseline gap-x-2">
            <SeverityBadge severity={vulnerability.severity} variant="text" />
            <Link
              to="/vulnerabilities/$id"
              params={{ id: vulnerability.id }}
              className="break-words hover:underline"
            >
              {vulnerability.name}
            </Link>
            {vulnerability.cveIds
              .filter((cve) => !vulnerability.name.includes(cve))
              .map((cve) => (
                <span key={cve} className="font-mono text-xs text-muted-foreground">
                  {cve}
                </span>
              ))}
          </div>
        )}
        {issue && (
          <Link to="/issues/$id" params={{ id: issue.id }} className="block break-words hover:underline">
            <span className="text-muted-foreground">#{issue.no}</span> {issue.title}
          </Link>
        )}
        {event.changes.length > 0 && (
          <ul className="space-y-0.5">
            {event.changes.map((change, index) => (
              <ChangeLine key={`${change.field}-${index}`} change={change} isNew={isNew} />
            ))}
          </ul>
        )}
        {hintKey && <p className="text-muted-foreground">{t(hintKey)}</p>}
      </div>
    </li>
  );
}

/** What changed on a host, newest first and grouped by day. `assetId` is a host, not a service. */
export function AssetHistory({ assetId }: { assetId: string }) {
  const t = useT();
  const [category, setCategory] = useState<AssetHistoryCategory | undefined>();
  const [includeInfo, setIncludeInfo] = useState(false);
  const { data, isLoading, isError, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useAssetsControllerGetAssetHistoryInfinite(
      assetId,
      { limit: EVENTS_PER_PAGE, category, includeInfo: includeInfo || undefined },
      {
        query: {
          initialPageParam: 1,
          getNextPageParam: (last) => (last.hasNextPage ? last.page + 1 : undefined),
          refetchOnWindowFocus: false,
        },
      },
    );

  const days = new Map<string, AssetHistoryEventDto[]>();
  for (const event of data?.pages.flatMap((page) => page.data) ?? []) {
    const day = formatDate(event.at, 'PPP');
    days.set(day, [...(days.get(day) ?? []), event]);
  }

  return (
    <Card>
      <CardHeader className="gap-3">
        <CardTitle>{t('assets.history.title')}</CardTitle>
        <CardDescription>{t('assets.history.description')}</CardDescription>
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTERS.map((filter) => (
            <Button
              key={filter.labelKey}
              size="sm"
              variant="outline"
              aria-pressed={category === filter.value}
              className={cn(
                'h-7 rounded-full',
                category === filter.value && 'border-primary bg-primary/10 text-primary',
              )}
              onClick={() => setCategory(filter.value)}
            >
              {t(filter.labelKey)}
            </Button>
          ))}
          <div className="flex items-center gap-2 sm:ml-auto">
            <Switch id="history-info" checked={includeInfo} onCheckedChange={setIncludeInfo} />
            <Label htmlFor="history-info" className="font-normal">
              {t('assets.history.showInfo')}
            </Label>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-6 pt-2">
        {isLoading ? (
          <div className="space-y-4" role="status" aria-busy="true">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : isError && !data ? (
          <DataTableError message={t('assets.history.loadFailed')} onRetry={refetch} />
        ) : days.size === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t(category ? 'assets.history.emptyFilter' : 'assets.history.empty')}
          </p>
        ) : (
          [...days].map(([day, events]) => (
            <section key={day} className="space-y-3">
              <h3 className="text-sm font-semibold">{day}</h3>
              <ol className="relative before:absolute before:inset-y-2 before:left-3.5 before:w-px before:bg-border">
                {events.map((event) => (
                  <HistoryRow key={event.id} event={event} />
                ))}
              </ol>
            </section>
          ))
        )}
        {hasNextPage && (
          <Button variant="outline" disabled={isFetchingNextPage} onClick={() => fetchNextPage()}>
            {isFetchingNextPage && <Loader2 className="size-4 animate-spin" />}
            {t('components.comments.loadMore')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
