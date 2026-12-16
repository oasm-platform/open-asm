import { NewBadge } from '@/components/common/new-badge';
import { formatDate, fromNow } from '@/lib/date-locale';
import { StatCard } from '@/components/common/stat-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import JobStatusBadge from '@/components/ui/job-status';
import { SeverityPill } from '@/components/vulnerabilities/severity-pill';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  formatCronLabel,
  getLocalTimezone,
  getNextRun,
} from '@/lib/cron-schedule';
import { t, useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { ProjectDetailSearch } from '@/routes/_authed/projects/$id/$tab';
import {
  DismissReason,
  ProjectActivityDtoKind,
  ProjectChange,
  ProjectTriggerType,
  VulnerabilityProvenance,
  useProjectsControllerGetOverview,
  useProjectsControllerGetVulnerabilities,
  type JobStatus,
  type Project,
  type ProjectActivityDto,
  type WeeklyNewVulnerabilitiesDto,
} from '@/services/apis/gen/queries';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Activity,
  Bug,
  CalendarClock,
  ChartColumnStacked,
  ShieldAlert,
  TrendingUp,
  Waypoints,
} from 'lucide-react';
import { memo, useMemo } from 'react';
import { SeverityBreakdown } from '../components/severity-bar';
import { ProvenanceBadge } from '../../vulnerabilities/components/provenance-badge';
import { TimelineSheet } from './vulnerabilities-tab';
import {
  assetCount,
  runTriggerLabel,
  SEVERITIES,
  totalOf,
  workflowLabel,
} from '../project-utils';


/** Rows of "To fix" (as many as the API's recent activity). */
const LIST_LIMIT = 15;

/** "To fix" and "Recent activity": one height, side by side; longer lists scroll. */
const LIST_CARD = 'h-[30rem]';
const LIST_CONTENT = 'flex min-h-0 flex-1 flex-col divide-y overflow-y-auto';

/** Dictionary keys, resolved at render. */
const AUDIT_LABELS: Record<string, string> = {
  'project.created': 'projects.overview.audit.created',
  'project.archived': 'projects.overview.audit.archived',
  'project.unarchived': 'projects.overview.audit.reopened',
};

/** How assets joined or left, after their count. */
const ASSET_CHANGES: Partial<Record<ProjectChange, string>> = {
  [ProjectChange.assetsadded]: 'projects.overview.assetChange.added',
  [ProjectChange.assetsdiscovered]: 'projects.overview.assetChange.discovered',
  [ProjectChange.assetsremoved]: 'projects.overview.assetChange.removed',
  [ProjectChange.scope]: 'projects.overview.assetChange.scope',
};

/** "+3 assets", "−1 asset" or "+3 / −1 assets". */
function assetDelta(added = 0, removed = 0): string {
  if (added && removed) return t('projects.overview.assetDelta', { added, removed });
  return added ? `+${assetCount(added)}` : `−${assetCount(removed)}`;
}

const DISMISS_REASONS: Record<DismissReason, string> = {
  [DismissReason.false_positive]: 'projects.overview.dismiss.falsePositive',
  [DismissReason.used_in_test]: 'projects.overview.dismiss.usedInTest',
  [DismissReason.wont_fix]: 'projects.overview.dismiss.wontFix',
  [DismissReason.risk_accepted]: 'projects.overview.dismiss.riskAccepted',
};

const WORKFLOW_CHANGES: Partial<Record<ProjectChange, string>> = {
  [ProjectChange.workflowadded]: 'projects.overview.workflowChange.added',
  [ProjectChange.workflowupdated]: 'projects.overview.workflowChange.edited',
  [ProjectChange.workflowremoved]: 'projects.overview.workflowChange.removed',
};

const vulnerabilityCount = (n: number) =>
  t('projects.overview.vulnerabilityCount', { count: n });

/**
 * New vulnerabilities per week, stacked by severity (critical at the base).
 * Severity keeps the colours it has everywhere in the console; since red,
 * orange and yellow are close for colour-blind readers, every week also has a
 * tooltip with each count, the legend names every colour, and a table carries
 * the same numbers for screen readers.
 */
export const WeeklyChart = memo(function WeeklyChart({
  weeks,
}: {
  weeks: WeeklyNewVulnerabilitiesDto[];
}) {
  const t = useT();
  const totals = weeks.map((week) => totalOf(week));
  const max = Math.max(1, ...totals);
  const ticks = [max, Math.round(max / 2), 0].filter(
    (tick, i, all) => all.indexOf(tick) === i,
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
        {SEVERITIES.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5">
            <span className={cn('size-2.5 rounded-sm', s.bar)} />
            {s.label}
          </span>
        ))}
      </div>
      <TooltipProvider delayDuration={100}>
        <div className="flex gap-2">
          <div className="flex h-40 flex-col justify-between pb-5 text-right text-[11px] tabular-nums text-muted-foreground">
            {ticks.map((tick) => (
              <span key={tick}>{tick}</span>
            ))}
          </div>
          <div className="relative grid flex-1 grid-cols-8 gap-2">
            <div className="pointer-events-none absolute inset-x-0 top-0 bottom-5 flex flex-col justify-between">
              {ticks.map((tick) => (
                <span
                  key={tick}
                  className="border-t border-dashed border-border"
                />
              ))}
            </div>
            {weeks.map((week, i) => (
              <div key={week.week} className="flex flex-col items-center gap-1">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className="relative flex h-40 w-full flex-col-reverse items-center justify-start rounded-sm hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t('projects.overview.weekAria', {
                        date: formatDate(week.week, 'dd MMM'),
                        n: totals[i],
                      })}
                    >
                      <span
                        className="flex w-3/5 max-w-8 flex-col-reverse gap-[2px] overflow-hidden rounded-t-[4px]"
                        style={{ height: `${(totals[i] / max) * 100}%` }}
                      >
                        {/* column-reverse: the first severity sits at the base */}
                        {SEVERITIES.map((s) =>
                          week[s.key] ? (
                            <span
                              key={s.key}
                              className={s.bar}
                              style={{ flexGrow: week[s.key], minHeight: 2 }}
                            />
                          ) : null,
                        )}
                      </span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    <p className="font-medium">
                      {t('projects.overview.weekTooltip', {
                        date: formatDate(week.week, 'dd MMM yyyy'),
                        n: totals[i],
                      })}
                    </p>
                    {SEVERITIES.map((s) => (
                      <p
                        key={s.key}
                        className="flex items-center gap-1.5 tabular-nums"
                      >
                        <span className={cn('size-2 rounded-sm', s.bar)} />
                        {s.label}: {week[s.key]}
                      </p>
                    ))}
                  </TooltipContent>
                </Tooltip>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {formatDate(week.week, 'dd/MM')}
                </span>
              </div>
            ))}
          </div>
        </div>
      </TooltipProvider>
      <table className="sr-only">
        <caption>{t('projects.overview.chartCaption')}</caption>
        <thead>
          <tr>
            <th>{t('projects.overview.week')}</th>
            {SEVERITIES.map((s) => (
              <th key={s.key}>{s.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={week.week}>
              <td>{week.week}</td>
              {SEVERITIES.map((s) => (
                <td key={s.key}>{week[s.key]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

/** " by Name" after a change someone made. */
function By({ name }: { name?: string }) {
  const t = useT();
  return name ? (
    <span className="text-muted-foreground"> {t('projects.overview.by', { name })}</span>
  ) : null;
}

function TabLink({
  projectId,
  tab,
  children,
}: {
  projectId: string;
  tab: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      to="/projects/$id/$tab"
      params={{ id: projectId, tab }}
      className="font-medium hover:underline"
    >
      {children}
    </Link>
  );
}

function ActivityItem({
  item,
  projectId,
}: {
  item: ProjectActivityDto;
  projectId: string;
}) {
  const t = useT();
  if (item.kind === ProjectActivityDtoKind.dismissed) {
    return (
      <span>
        <TabLink projectId={projectId} tab="vulnerabilities">
          {vulnerabilityCount(item.count ?? 0)}
        </TabLink>{' '}
        {t('projects.overview.dismissed')}
        {item.reason && (
          <span className="text-muted-foreground">
            {' '}
            · {t(DISMISS_REASONS[item.reason])}
          </span>
        )}
        <By name={item.actorName} />
      </span>
    );
  }
  if (item.kind === ProjectActivityDtoKind.audit) {
    const workflowChange = item.change && WORKFLOW_CHANGES[item.change];
    if (workflowChange) {
      return (
        <span>
          {t('projects.schedule.workflowFallback')}{' '}
          <TabLink projectId={projectId} tab="workflows">
            {workflowLabel({ name: item.workflowName })}
          </TabLink>{' '}
          {t(workflowChange)}
          <By name={item.actorName} />
        </span>
      );
    }
    const assetChange = item.change && ASSET_CHANGES[item.change];
    if (assetChange) {
      return (
        <span>
          <TabLink projectId={projectId} tab="assets">
            {assetDelta(item.added, item.removed)}
          </TabLink>{' '}
          {t(assetChange)}
          <By name={item.actorName} />
        </span>
      );
    }
    return (
      <span>
        {AUDIT_LABELS[item.ref] ? t(AUDIT_LABELS[item.ref]) : item.ref}
        {item.ref === 'project.created' && item.added ? (
          <>
            {' '}
            {t('projects.overview.with')}{' '}
            <TabLink projectId={projectId} tab="assets">
              {assetCount(item.added)}
            </TabLink>
          </>
        ) : null}
        <By name={item.actorName} />
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
      <Link
        to="/jobs/runs/$id"
        params={{ id: item.ref }}
        className="font-medium hover:underline"
      >
        {workflowLabel({ name: item.workflowName })}
      </Link>
      <span className="text-muted-foreground">
        {runTriggerLabel(item.jobRunType, item.triggerEvent)} ·{' '}
        {assetCount(item.scopeSize ?? 0)}
      </span>
      {item.runStatus && (
        <JobStatusBadge status={item.runStatus as JobStatus} />
      )}
      {(item.newVulnerabilities ?? 0) > 0 && (
        <Link
          to="/projects/$id/$tab"
          params={{ id: projectId, tab: 'vulnerabilities' }}
          search={{ run: item.ref, provenance: VulnerabilityProvenance.new }}
          className="inline-flex self-center"
        >
          <NewBadge
            count={item.newVulnerabilities}
            title={t('components.newBadge.vulnerabilitiesTitle')}
          />
        </Link>
      )}
      {(item.recurringVulnerabilities ?? 0) > 0 && (
        <span className="text-muted-foreground">
          {t('projects.overview.recurring', { n: item.recurringVulnerabilities ?? 0 })}
        </span>
      )}
    </span>
  );
}

export function OverviewTab({
  projectId,
  project,
}: {
  projectId: string;
  project: Project;
}) {
  const t = useT();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as ProjectDetailSearch;
  // The same sheet, and URL, as a row of the Vulnerabilities tab.
  const setVulnerability = (vulnerability?: string) =>
    void navigate({
      to: '/projects/$id/$tab',
      params: { id: projectId, tab: 'overview' },
      search: { ...search, vulnerability },
      replace: true,
    });
  const timezone = getLocalTimezone();
  const { data: overview, isLoading } =
    useProjectsControllerGetOverview(projectId);
  const { data: todo } = useProjectsControllerGetVulnerabilities(projectId, {
    page: 1,
    limit: LIST_LIMIT,
  });

  // Soonest cron of any workflow, with the workflow it runs.
  const next = useMemo(() => {
    let best: { at: Date; workflow: string; cron: string } | null = null;
    for (const binding of project.projectWorkflows ?? []) {
      for (const trigger of binding.triggers ?? []) {
        if (
          trigger.type !== ProjectTriggerType.cron ||
          !trigger.enabled ||
          !trigger.cron
        ) {
          continue;
        }
        const at = getNextRun(trigger.cron, timezone);
        if (at && (!best || at < best.at)) {
          best = {
            at,
            workflow: workflowLabel(binding.workflow),
            cron: trigger.cron,
          };
        }
      }
    }
    return best;
  }, [project.projectWorkflows, timezone]);

  const onEvents = (project.projectWorkflows ?? []).some((binding) =>
    (binding.triggers ?? []).some(
      (trigger) => trigger.type === ProjectTriggerType.event && trigger.enabled,
    ),
  );

  if (isLoading || !overview) {
    return (
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {[...Array(4)].map((_, i) => (
          <div
            key={i}
            className="h-24 animate-pulse rounded-xl border bg-muted/40"
          />
        ))}
      </div>
    );
  }

  const open = totalOf(overview.openVulnerabilities);
  const freshRuns = overview.newVulnerabilityRuns;

  const goTab = (tab: string, search?: Record<string, string>) =>
    navigate({
      to: '/projects/$id/$tab',
      params: { id: projectId, tab },
      search,
    });

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label={t('projects.tabs.assets')}
          value={String(overview.totalAssets)}
          icon={Waypoints}
          onClick={() => goTab('assets')}
        >
          <span className="text-sm text-muted-foreground">
            {t('projects.overview.newAssets', { n: overview.newAssets })}
          </span>
        </StatCard>
        <StatCard
          label={t('projects.overview.openVulnerabilities')}
          value={String(open)}
          icon={Bug}
          onClick={() => goTab('vulnerabilities')}
        >
          <SeverityBreakdown counts={overview.openVulnerabilities} />
        </StatCard>
        <StatCard
          label={t('projects.overview.newIn7Days')}
          value={`+${overview.newVulnerabilities}`}
          icon={TrendingUp}
          onClick={() =>
            goTab('vulnerabilities', {
              provenance: VulnerabilityProvenance.new,
            })
          }
        >
          <span className="truncate text-sm text-muted-foreground">
            {freshRuns.length
              ? t('projects.overview.fromRuns', {
                  workflows: [
                    ...new Set(
                      freshRuns.map((run) =>
                        workflowLabel({ name: run.workflowName }),
                      ),
                    ),
                  ].join(', '),
                  count: freshRuns.length,
                })
              : t('projects.overview.noNewFindings')}
          </span>
        </StatCard>
        <StatCard
          label={t('projects.list.nextRun')}
          value={next ? fromNow(next.at) : '—'}
          icon={CalendarClock}
          onClick={() => goTab('schedule')}
        >
          <span
            className="truncate text-sm text-muted-foreground"
            title={next?.cron}
          >
            {next
              ? `${next.workflow} · ${formatCronLabel(next.cron, timezone) ?? next.cron}`
              : onEvents
                ? t('projects.overview.onEvents')
                : t('projects.overview.onlyByHand')}
          </span>
        </StatCard>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ChartColumnStacked className="size-5 text-primary" />
            {t('projects.overview.weeklyTitle')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <WeeklyChart weeks={overview.weekly} />
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-5">
        <Card className={cn(LIST_CARD, 'lg:col-span-3')}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="size-5 text-primary" />
              {t('projects.overview.toFix')}
            </CardTitle>
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0"
              onClick={() => goTab('vulnerabilities')}
            >
              {t('projects.overview.seeAll')}
            </Button>
          </CardHeader>
          <CardContent className={LIST_CONTENT}>
            {(todo?.data ?? []).length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                {t('projects.overview.noOpen')}
              </p>
            ) : (
              (todo?.data ?? []).map((vuln) => (
                <button
                  key={vuln.id}
                  type="button"
                  onClick={() => setVulnerability(vuln.id)}
                  className="-mx-2 flex items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <SeverityPill severity={vuln.severity} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">{vuln.name}</p>
                    <p className="truncate text-sm text-muted-foreground">
                      {vuln.assetValue}
                    </p>
                  </div>
                  <ProvenanceBadge
                    provenance={vuln.provenance}
                    timesSeen={vuln.timesSeen}
                  />
                </button>
              ))
            )}
          </CardContent>
        </Card>
        <Card className={cn(LIST_CARD, 'lg:col-span-2')}>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Activity className="size-5 text-primary" />
              {t('projects.overview.recentActivity')}
            </CardTitle>
          </CardHeader>
          <CardContent className={LIST_CONTENT}>
            {overview.activity.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                {t('projects.overview.nothingYet')}
              </p>
            ) : (
              overview.activity.map((item) => (
                // Baseline: a detail that wraps keeps its first line level
                // with the time
                <div
                  key={`${item.kind}-${item.ref}-${item.at}`}
                  className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-baseline gap-2 py-2 text-sm"
                >
                  <span
                    className="truncate whitespace-nowrap tabular-nums text-muted-foreground"
                    title={formatDate(item.at, 'yyyy-MM-dd HH:mm')}
                  >
                    {fromNow(item.at)}
                  </span>
                  <ActivityItem item={item} projectId={projectId} />
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      <TimelineSheet
        projectId={projectId}
        vulnerabilityId={search.vulnerability}
        onClose={() => setVulnerability(undefined)}
      />
    </div>
  );
}
