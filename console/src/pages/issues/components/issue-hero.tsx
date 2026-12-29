import { HeroCard, HeroMetric } from '@/components/common/hero-card';
import { UserAvatar } from '@/components/common/user-avatar';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { dateFnsLocale, formatDate } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { IssueDetailDto } from '@/services/apis/gen/queries';
import { formatDistanceToNowStrict } from 'date-fns';
import { CalendarClock } from 'lucide-react';
import {
  daysOverdue,
  dueState,
  formatIssueNo,
  type IssuePriority,
} from '../issue-utils';
import { IssueStatusBadge, IssueTypeChip, PriorityBadge } from './issue-chips';

/** Accent on the panel's edge, by priority. */
const PRIORITY_BAR: Record<IssuePriority, string> = {
  p1: 'bg-red-600',
  p2: 'bg-orange-500',
  p3: 'bg-yellow-500',
  p4: 'bg-slate-400',
};

function DueMetric({ issue }: { issue: IssueDetailDto }) {
  const t = useT();
  const state = dueState(issue.dueAt, issue.status);
  const tone = cn(
    state === 'overdue' && 'text-red-600 dark:text-red-400',
    state === 'soon' && 'text-amber-600 dark:text-amber-400',
  );
  return (
    <HeroMetric
      label={t('issues.hero.due')}
      sub={
        issue.dueAt && state === 'overdue' ? (
          <span className={tone}>
            {t('issues.props.daysOverdue', { n: daysOverdue(issue.dueAt) })}
          </span>
        ) : state === 'soon' ? (
          <span className={tone}>{t('issues.props.dueSoon')}</span>
        ) : undefined
      }
    >
      {issue.dueAt ? (
        <span className={tone}>{formatDate(issue.dueAt, 'dd MMM yyyy')}</span>
      ) : (
        <span className="text-muted-foreground">—</span>
      )}
    </HeroMetric>
  );
}

/**
 * Top of the issue page: number, state, priority and type, then who owns it,
 * when it is due and where it comes from, plus the fix progress of a
 * remediation issue.
 */
export function IssueHero({
  issue,
  sourceLabel,
}: {
  issue: IssueDetailDto;
  sourceLabel: string;
}) {
  const t = useT();
  const { assignee, progress } = issue;

  return (
    <HeroCard
      accent={PRIORITY_BAR[issue.priority]}
      testId="issue-hero"
      metrics={[
        <HeroMetric key="assignee" label={t('issues.props.assignee')}>
          {assignee ? (
            <>
              <UserAvatar user={assignee} className="size-6" />
              <span className="truncate" title={assignee.name}>
                {assignee.name}
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">
              {t('issues.hero.unassigned')}
            </span>
          )}
        </HeroMetric>,
        <DueMetric key="due" issue={issue} />,
        <HeroMetric key="source" label={t('issues.col.source')}>
          <span className="truncate" title={sourceLabel}>
            {sourceLabel}
          </span>
        </HeroMetric>,
        ...(progress && progress.total > 0
          ? [
              <HeroMetric
                key="progress"
                label={t('issues.hero.fixProgress')}
                sub={
                  <Progress
                    value={Math.round((progress.done / progress.total) * 100)}
                    aria-label={t('issues.hero.fixProgress')}
                    className="mt-1 h-1.5"
                  />
                }
              >
                {progress.done}
                <span className="text-sm font-normal text-muted-foreground">
                  {t('issues.hero.fixedOf', { total: progress.total })}
                </span>
              </HeroMetric>,
            ]
          : []),
      ]}
    >
      <div className="flex flex-wrap items-center gap-1.5 [&>*]:h-6 [&>*]:rounded-md">
        <Badge variant="outline" className="font-mono">
          {formatIssueNo(issue.no)}
        </Badge>
        <IssueStatusBadge status={issue.status} />
        <PriorityBadge priority={issue.priority} />
        <IssueTypeChip type={issue.type} />
      </div>
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="flex size-5 shrink-0 items-center justify-center">
          <CalendarClock className="size-4" />
        </span>
        <span>
          {t('issues.hero.opened', {
            time: formatDistanceToNowStrict(new Date(issue.createdAt), {
              addSuffix: true,
              locale: dateFnsLocale(),
            }),
          })}
          {issue.createdBy
            ? t('issues.hero.by', { name: issue.createdBy.name })
            : ''}
        </span>
      </div>
    </HeroCard>
  );
}
