import { EmptyState } from '@/components/common/states/empty-state';
import {
  Timeline,
  TimelineDay,
  TimelineDays,
  TIMELINE_TONES,
  TimelineItem,
  TimelineMarker,
  TimelineSkeleton,
} from '@/components/timeline/timeline';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SeverityPill } from '@/components/vulnerabilities/severity-pill';
import { formatDate, fromToday } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  AssetHistoryCategory,
  type AssetHistoryEventDto,
  type AssetHistoryGoneReason,
  AssetHistoryKind,
  useAssetsControllerGetAssetHistoryInfinite,
} from '@/services/apis/gen/queries';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Bug,
  CircleDot,
  EthernetPort,
  FileBadge,
  Globe,
  Loader2,
  type LucideIcon,
  MapPin,
  Network,
  Server,
} from 'lucide-react';
import { useMemo } from 'react';
import { AssetHistoryChanges } from './asset-history-changes';
import { groupAssetHistory } from './asset-history-groups';
import BadgeList from './badge-list';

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

const { red: BAD, amber: WARN, green: GOOD, muted: PLAIN } = TIMELINE_TONES;

const KINDS: Record<AssetHistoryKind, { labelKey: string; tone: string }> = {
  host_discovered: { labelKey: 'assets.history.kind.hostDiscovered', tone: PLAIN },
  port_opened: { labelKey: 'assets.history.kind.portOpened', tone: WARN },
  port_closed: { labelKey: 'assets.history.kind.portClosed', tone: PLAIN },
  no_open_ports: { labelKey: 'assets.history.kind.noOpenPorts', tone: WARN },
  ports_back: { labelKey: 'assets.history.kind.portsBack', tone: PLAIN },
  website_found: { labelKey: 'assets.history.kind.websiteFound', tone: PLAIN },
  website_changed: { labelKey: 'assets.history.kind.websiteChanged', tone: PLAIN },
  website_down: { labelKey: 'assets.history.kind.websiteDown', tone: WARN },
  website_up: { labelKey: 'assets.history.kind.websiteUp', tone: PLAIN },
  certificate_changed: { labelKey: 'assets.history.kind.certificateChanged', tone: PLAIN },
  ip_changed: { labelKey: 'assets.history.kind.ipChanged', tone: PLAIN },
  vulnerability_found: { labelKey: 'assets.history.kind.vulnerabilityFound', tone: BAD },
  vulnerability_resurfaced: { labelKey: 'assets.history.kind.vulnerabilityResurfaced', tone: BAD },
  // Green needs evidence: see toneOf.
  vulnerability_gone: { labelKey: 'assets.history.kind.vulnerabilityGone', tone: PLAIN },
  vulnerability_fix_claimed: { labelKey: 'assets.history.kind.vulnerabilityFixClaimed', tone: PLAIN },
  vulnerability_dismissed: { labelKey: 'assets.history.kind.vulnerabilityDismissed', tone: PLAIN },
  vulnerability_reopened: { labelKey: 'assets.history.kind.vulnerabilityReopened', tone: PLAIN },
  vulnerability_risk_expired: { labelKey: 'assets.history.kind.vulnerabilityRiskExpired', tone: WARN },
  issue_created: { labelKey: 'assets.history.kind.issueCreated', tone: PLAIN },
  issue_linked: { labelKey: 'assets.history.kind.issueLinked', tone: PLAIN },
  issue_status_changed: { labelKey: 'assets.history.kind.issueStatusChanged', tone: PLAIN },
};

/** What a finding that is no longer found may look like, by the reason for it. */
const GONE: Record<AssetHistoryGoneReason, { hintKey: string; tone: string }> = {
  host_answered: { hintKey: 'assets.history.hint.goneAnswered', tone: GOOD },
  port_closed: { hintKey: 'assets.history.hint.gonePortClosed', tone: WARN },
  no_answer: { hintKey: 'assets.history.hint.goneNoAnswer', tone: WARN },
  unknown: { hintKey: 'assets.history.hint.goneUnknown', tone: PLAIN },
};

/** Events whose ports are the ones that are gone. */
const GONE_PORTS: AssetHistoryKind[] = [AssetHistoryKind.port_closed, AssetHistoryKind.no_open_ports];

/** The first certificate and address of a host are found, not changed. */
function labelKeyOf(event: AssetHistoryEventDto): string {
  const first = event.changes.length > 0 && event.changes.every((change) => change.from === null);
  if (first && event.kind === AssetHistoryKind.certificate_changed) {
    return 'assets.history.kind.certificateFound';
  }
  if (first && event.kind === AssetHistoryKind.ip_changed) {
    return 'assets.history.kind.ipFound';
  }
  return KINDS[event.kind].labelKey;
}

function toneOf(event: AssetHistoryEventDto): string {
  return event.goneReason ? GONE[event.goneReason].tone : KINDS[event.kind].tone;
}

function hintKeyOf(event: AssetHistoryEventDto): string | null {
  if (event.kind === AssetHistoryKind.no_open_ports) return 'assets.history.hint.noOpenPorts';
  return event.goneReason ? GONE[event.goneReason].hintKey : null;
}

/** Time of day; hovering or focusing it shows the full date and time. */
function EventTime({ value }: { value: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time
          dateTime={value}
          tabIndex={0}
          className="rounded-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {formatDate(value, 'HH:mm')}
        </time>
      </TooltipTrigger>
      <TooltipContent>{formatDate(value, 'dd MMM yyyy HH:mm')}</TooltipContent>
    </Tooltip>
  );
}

function HistoryRow({ event, joined }: { event: AssetHistoryEventDto; joined: boolean }) {
  const t = useT();
  const hintKey = hintKeyOf(event);
  const { vulnerability, issue } = event;
  return (
    <TimelineItem
      joined={joined}
      marker={<TimelineMarker icon={ICONS[event.category]} tone={toneOf(event)} />}
    >
      <div className="min-w-0 flex-1 space-y-1 text-sm">
        <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="min-w-0 break-words text-[15px] font-medium">{t(labelKeyOf(event))}</span>
          {event.ports.length > 0 && (
            <BadgeList
              list={event.ports}
              Icon={EthernetPort}
              badgeClassName={cn(GONE_PORTS.includes(event.kind) && 'text-muted-foreground line-through')}
            />
          )}
          <span className="flex items-center gap-2 text-muted-foreground">
            <span aria-hidden>·</span>
            <EventTime value={event.at} />
          </span>
        </div>
        {vulnerability && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <SeverityPill severity={vulnerability.severity} />
            <Link
              to="/vulnerabilities/$id"
              params={{ id: vulnerability.id }}
              className="min-w-0 font-medium wrap-anywhere hover:underline"
            >
              {vulnerability.name}
            </Link>
            {vulnerability.cveIds
              .filter((cve) => !vulnerability.name.includes(cve))
              .map((cve) => (
                <Badge key={cve} variant="outline" className="h-5 font-mono text-xs">
                  {cve}
                </Badge>
              ))}
          </div>
        )}
        {issue && (
          <Link to="/issues/$id" params={{ id: issue.id }} className="block break-words hover:underline">
            <span className="text-muted-foreground">#{issue.no}</span> {issue.title}
          </Link>
        )}
        {event.changes.length > 0 && <AssetHistoryChanges event={event} />}
        {hintKey && <p className="text-muted-foreground">{t(hintKey)}</p>}
      </div>
    </TimelineItem>
  );
}

/** Why there is nothing to show, and the one thing that may bring something up. */
function HistoryEmpty({
  category,
  includeInfo,
  onShowInfo,
  onShowAll,
}: {
  category?: AssetHistoryCategory;
  includeInfo: boolean;
  onShowInfo: () => void;
  onShowAll: () => void;
}) {
  const t = useT();
  const infoHidden =
    !includeInfo && (!category || category === AssetHistoryCategory.vulnerability);
  const action = infoHidden
    ? { labelKey: 'assets.history.showInfo', onClick: onShowInfo }
    : category
      ? { labelKey: 'assets.history.showAll', onClick: onShowAll }
      : null;
  return (
    <EmptyState
      compact
      title={t(category ? 'assets.history.emptyFilter' : 'assets.history.empty')}
      description={infoHidden ? t('assets.history.infoHidden') : undefined}
      action={
        action && (
          <Button variant="outline" size="sm" onClick={action.onClick}>
            {t(action.labelKey)}
          </Button>
        )
      }
    />
  );
}

/** The filter and the switch live in the URL, so going back from a finding keeps them. */
function useHistoryFilters() {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  const category = Object.values(AssetHistoryCategory).find((value) => value === search.category);
  const includeInfo = search.info === true || search.info === 'true';

  const update = (next: { category?: AssetHistoryCategory; info?: true }) =>
    void navigate({
      to: '.',
      search: ((prev: Record<string, unknown>) => {
        const merged: Record<string, unknown> = { ...prev, ...next };
        for (const key of Object.keys(merged)) {
          if (merged[key] === undefined) delete merged[key];
        }
        return merged;
      }) as never,
      replace: true,
      resetScroll: false,
    });

  return {
    category,
    includeInfo,
    setCategory: (value: AssetHistoryCategory | undefined) => update({ category: value }),
    setIncludeInfo: (value: boolean) => update({ info: value || undefined }),
  };
}

/** What changed on a host, newest first and grouped by day. `assetId` is a host, not a service. */
export function AssetHistory({ assetId }: { assetId: string }) {
  const t = useT();
  const { category, includeInfo, setCategory, setIncludeInfo } = useHistoryFilters();
  // Informational findings are findings: the switch means nothing under other filters.
  const infoApplies = !category || category === AssetHistoryCategory.vulnerability;
  const {
    data,
    isLoading,
    isError,
    refetch,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useAssetsControllerGetAssetHistoryInfinite(
    assetId,
    { limit: EVENTS_PER_PAGE, category, includeInfo: (infoApplies && includeInfo) || undefined },
    {
      query: {
        initialPageParam: undefined,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        refetchOnWindowFocus: false,
      },
    },
  );

  const events = useMemo(
    () => groupAssetHistory(data?.pages.flatMap((page) => page.data) ?? []),
    [data],
  );
  const days = new Map<string, AssetHistoryEventDto[]>();
  for (const event of events) {
    const day = formatDate(event.at, 'dd MMM yyyy');
    const list = days.get(day);
    if (list) list.push(event);
    else days.set(day, [event]);
  }
  const loadMoreFailed = isFetchNextPageError && !isFetchingNextPage;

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
          {infoApplies && (
            <div className="flex items-center gap-2 sm:ml-auto">
              <Switch id="history-info" checked={includeInfo} onCheckedChange={setIncludeInfo} />
              <Label htmlFor="history-info" className="font-normal">
                {t('assets.history.showInfo')}
              </Label>
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-6 pt-2">
        {isLoading ? (
          <TimelineSkeleton />
        ) : isError && !data ? (
          <DataTableError message={t('assets.history.loadFailed')} onRetry={refetch} />
        ) : days.size === 0 ? (
          <HistoryEmpty
            category={category}
            includeInfo={includeInfo}
            onShowInfo={() => setIncludeInfo(true)}
            onShowAll={() => setCategory(undefined)}
          />
        ) : (
          <TimelineDays>
            {[...days].map(([day, dayEvents]) => (
              <TimelineDay key={day} label={day} note={fromToday(dayEvents[0].at)}>
                <Timeline aria-label={day}>
                  {dayEvents.map((event) => (
                    <HistoryRow key={event.id} event={event} joined={event !== events[events.length - 1]} />
                  ))}
                </Timeline>
              </TimelineDay>
            ))}
          </TimelineDays>
        )}
        {hasNextPage && (
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" disabled={isFetchingNextPage} onClick={() => fetchNextPage()}>
              {isFetchingNextPage && <Loader2 className="size-4 animate-spin" />}
              {t(loadMoreFailed ? 'common.retry' : 'components.comments.loadMore')}
            </Button>
            {loadMoreFailed && (
              <p role="alert" className="text-sm text-destructive">
                {t('assets.history.loadMoreFailed')}
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
