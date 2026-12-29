import { HeroCard, HeroMetric as Metric } from '@/components/common/hero-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  CveFlagBadges,
  DetectionStatusBadge,
  IssueRefLink,
  SlaDue,
} from '@/components/vulnerabilities/lifecycle-badges';
import {
  DISMISS_REASON_LABELS,
  isRiskAccepted,
  labelOf,
} from '@/components/vulnerabilities/lifecycle';
import { usePermission } from '@/hooks/usePermission';
import { formatDate } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  useIssuesControllerGetById,
  useVulnerabilitiesControllerGetSettings,
  type VulnerabilityDetailDto,
} from '@/services/apis/gen/queries';
import { Link } from '@tanstack/react-router';
import { assetText } from '@/pages/assets/asset-links';
import { differenceInCalendarDays, subDays } from 'date-fns';
import { ClipboardList, Globe } from 'lucide-react';
import { CreateIssueDialog } from '../create-issue-dialog';
import { SEVERITIES } from '../../../projects/project-utils';
import { SourcesList } from './side-cards';
import {
  SeverityPill,
  severityOf,
} from '@/components/vulnerabilities/severity-pill';

export { SeverityPill, severityOf };

/** Locale-aware day; a missing or malformed date reads as a dash instead of throwing. */
const fmt = (d?: string | null) => formatDate(d, 'dd MMM yyyy');

type SeverityKey = (typeof SEVERITIES)[number]['key'];

/** "CVSS v3.1" of a vector; one without a prefix is v2. */
const cvssVersion = (vector: string) =>
  `CVSS v${/^CVSS:(\d+(?:\.\d+)?)/i.exec(vector)?.[1] ?? '2'}`;

/** Dismissal, risk acceptance or fix claim — whatever a person decided. */
function TriageChip({ data }: { data: VulnerabilityDetailDto }) {
  const t = useT();
  const d = data.dismissal;
  if (d) {
    const risk = d.reason === 'risk_accepted';
    return (
      <Badge
        variant="outline"
        className={cn(
          'h-6 rounded-md',
          risk && 'border-amber-500/40 text-amber-700 dark:text-amber-300',
        )}
      >
        {labelOf(DISMISS_REASON_LABELS, d.reason)}
        {risk && d.expiresAt
          ? t('vulnerabilities.hero.until', { date: fmt(d.expiresAt) })
          : ''}
      </Badge>
    );
  }
  if (data.fixClaimedAt && data.detectionStatus !== 'fixed') {
    return (
      <Badge
        variant="outline"
        className="h-6 rounded-md border-primary/40 text-primary"
      >
        {t('vulnerabilities.hero.fixClaimed')}
      </Badge>
    );
  }
  return null;
}

function SlaMetric({ data }: { data: VulnerabilityDetailDto }) {
  const t = useT();
  const { data: settings, isLoading } =
    useVulnerabilitiesControllerGetSettings();
  const severity: SeverityKey = severityOf(data.severity).key;
  const policyDays = settings?.slaDays?.[severity] ?? null;
  const paused = isRiskAccepted(data.dismissal);
  const severityName = t(`vulnerabilities.severity.${severity}`);
  const label =
    policyDays && !data.isPotential
      ? t('vulnerabilities.hero.slaLabelDays', {
          severity: severityName,
          days: policyDays,
        })
      : t('vulnerabilities.hero.slaLabel', { severity: severityName });

  if (isLoading) {
    return (
      <Metric label={t('vulnerabilities.hero.sla')} testId="sla-card">
        <Skeleton className="h-6 w-24" />
      </Metric>
    );
  }
  if (data.detectionStatus === 'fixed') {
    return (
      <Metric
        label={label}
        testId="sla-card"
        sub={t('vulnerabilities.hero.fixedOn', { date: fmt(data.fixedAt) })}
      >
        <span className="text-emerald-600 dark:text-emerald-400">
          {t('vulnerabilities.hero.closed')}
        </span>
      </Metric>
    );
  }
  if (!data.dueAt || !policyDays) {
    return (
      <Metric
        label={label}
        testId="sla-card"
        // The severity can have an SLA while this finding has no deadline
        sub={
          data.isPotential
            ? t('vulnerabilities.hero.noSlaPotential')
            : policyDays
              ? undefined
              : t('vulnerabilities.hero.noSla')
        }
      >
        <span className="text-muted-foreground">—</span>
      </Metric>
    );
  }

  const due = new Date(data.dueAt);
  const used = differenceInCalendarDays(new Date(), subDays(due, policyDays));
  const percent = Math.min(
    100,
    Math.max(0, Math.round((used / policyDays) * 100)),
  );
  const overdue = due < new Date();

  return (
    <Metric
      label={label}
      testId="sla-card"
      sub={
        <div className="flex flex-col gap-1.5">
          <span>
            {paused
              ? t('vulnerabilities.hero.pausedRisk')
              : t('vulnerabilities.hero.due', { date: fmt(data.dueAt) })}
            {data.resurfacedCount > 0 &&
            settings?.slaRestartOnResurface &&
            !paused
              ? t('vulnerabilities.hero.restarted')
              : ''}
          </span>
          <Progress
            value={percent}
            aria-label={t('vulnerabilities.hero.slaUsed')}
            className={cn(
              'h-1.5',
              paused && 'opacity-50',
              overdue &&
                !paused &&
                '[&>[data-slot=progress-indicator]]:bg-red-500',
              !overdue &&
                percent >= 75 &&
                !paused &&
                '[&>[data-slot=progress-indicator]]:bg-amber-500',
            )}
          />
        </div>
      }
    >
      <span className="text-base">
        <SlaDue
          dueAt={data.dueAt}
          status={data.detectionStatus}
          paused={paused}
        />
      </span>
    </Metric>
  );
}

function IssueMetric({
  data,
  onCreated,
}: {
  data: VulnerabilityDetailDto;
  onCreated?: () => void;
}) {
  const t = useT();
  const { hasPermission } = usePermission();
  const issueId = data.openIssue?.id ?? '';
  const { data: issue, isLoading } = useIssuesControllerGetById(issueId, {
    query: { enabled: !!issueId },
  });

  if (!data.openIssue) {
    return (
      <Metric
        label={t('vulnerabilities.hero.issue')}
        testId="issue-card"
        sub={t('vulnerabilities.hero.noIssue')}
      >
        {hasPermission('workspace.write') ? (
          <CreateIssueDialog
            vulnerabilities={[data]}
            onCreated={onCreated}
            trigger={
              <Button variant="outline" size="sm" className="h-7">
                <ClipboardList className="mr-1 size-3.5" />
                {t('vulnerabilities.hero.createIssue')}
              </Button>
            }
          />
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </Metric>
    );
  }

  return (
    <Metric
      label={t('vulnerabilities.hero.issue')}
      testId="issue-card"
      sub={
        isLoading ? (
          <Skeleton className="h-3.5 w-28" />
        ) : (
          <span className="block truncate" title={issue?.title}>
            {issue?.title}
            {issue?.assignee ? ` · ${issue.assignee.name}` : ''}
          </span>
        )
      }
    >
      <IssueRefLink issue={data.openIssue} />
      <span className="text-sm font-normal capitalize text-muted-foreground">
        {data.openIssue.status.replace(/_/g, ' ')}
      </span>
    </Metric>
  );
}

/**
 * Top of the finding page: what it is, where, how bad and what is being done
 * about it, before any tab is opened. Sightings are in the lifecycle card and
 * CVE/CWE ids in the classification card, not repeated here.
 */
export function DetailHero({
  data,
  onChange,
}: {
  data: VulnerabilityDetailDto;
  onChange?: () => void;
}) {
  const t = useT();
  const severity = severityOf(data.severity);

  return (
    <HeroCard
      accent={severity.bar}
      testId="vulnerability-hero"
      metrics={[
        <Metric
          key="cvss"
          label={t('vulnerabilities.hero.cvss')}
          sub={
            !data.cvssScore
              ? t('vulnerabilities.hero.notScored')
              : data.cvssMetric
                ? cvssVersion(data.cvssMetric)
                : t('vulnerabilities.hero.noVector')
          }
        >
          {data.cvssScore ? (
            <>
              {data.cvssScore.toFixed(1)}
              <span className="text-sm font-normal text-muted-foreground">
                / 10
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </Metric>,
        <Metric
          key="epss"
          label={t('vulnerabilities.hero.epss')}
          sub={
            data.epssScore
              ? t('vulnerabilities.hero.epssHint')
              : t('vulnerabilities.hero.notScored')
          }
        >
          {data.epssScore ? (
            `${(data.epssScore * 100).toFixed(2)}%`
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </Metric>,
        <SlaMetric key="sla" data={data} />,
        <IssueMetric key="issue" data={data} onCreated={onChange} />,
      ]}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <SeverityPill severity={data.severity} />
        <DetectionStatusBadge
          status={data.detectionStatus}
          className="rounded-md"
        />
        <CveFlagBadges {...data} />
        <TriageChip data={data} />
      </div>
      {data.asset && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-2">
            <span className="flex size-5 shrink-0 items-center justify-center">
              <Globe className="size-4" />
            </span>
            <Link
              to="/assets"
              search={{ tab: 'service', q: assetText(data.asset.value) }}
              className="truncate font-medium text-foreground hover:underline"
            >
              {data.asset.value}
            </Link>
          </span>
          {data.asset.targetId && (
            <Link
              to="/targets/$id"
              params={{ id: data.asset.targetId }}
              className="text-xs hover:text-primary hover:underline"
            >
              {t('vulnerabilities.overview.openTarget')}
            </Link>
          )}
        </div>
      )}
      <SourcesList data={data} />
    </HeroCard>
  );
}
