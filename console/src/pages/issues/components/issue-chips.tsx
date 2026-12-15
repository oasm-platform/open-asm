import { UserAvatar } from '@/components/comments/comment-thread';
import { Badge } from '@/components/ui/badge';
import type { BadgeAppearance, BadgeTone } from '@/components/ui/badge-tones';
import { Progress } from '@/components/ui/progress';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { IssueProgressDto, IssueUserDto } from '@/services/apis/gen/queries';
import { format } from 'date-fns';
import {
  daysOverdue,
  dueState,
  ISSUE_PRIORITY_HINT,
  ISSUE_PRIORITY_LABELS,
  ISSUE_STATUS_LABELS,
  ISSUE_TYPE_LABELS,
  type IssuePriority,
  type IssueStatus,
  type IssueType,
} from '../issue-utils';

const TYPE_TONES: Record<IssueType, BadgeTone> = {
  vulnerability_remediation: 'danger',
  task: 'neutral',
  asset_review: 'violet',
  scan_failure: 'warning',
};

export function IssueTypeChip({ type }: { type: IssueType }) {
  useT(); // re-render on language change
  return (
    <Badge tone={TYPE_TONES[type] ?? 'neutral'}>
      {ISSUE_TYPE_LABELS[type] ?? type}
    </Badge>
  );
}

const STATUS_TONES: Record<IssueStatus, BadgeTone> = {
  open: 'info',
  in_progress: 'warning',
  resolved: 'success',
  closed: 'neutral',
};

export function IssueStatusBadge({ status }: { status: IssueStatus }) {
  useT(); // re-render on language change
  return (
    <Badge tone={STATUS_TONES[status] ?? 'neutral'} shape="pill" dot>
      {ISSUE_STATUS_LABELS[status] ?? status}
    </Badge>
  );
}

const PRIORITY_BADGES: Record<
  IssuePriority,
  { tone: BadgeTone; appearance: BadgeAppearance }
> = {
  p1: { tone: 'danger', appearance: 'solid' },
  p2: { tone: 'orange', appearance: 'solid' },
  p3: { tone: 'warning', appearance: 'soft' },
  p4: { tone: 'neutral', appearance: 'outline' },
};

export function PriorityBadge({ priority }: { priority: IssuePriority }) {
  useT(); // re-render on language change
  return (
    <Badge
      tone={PRIORITY_BADGES[priority]?.tone}
      appearance={PRIORITY_BADGES[priority]?.appearance}
      title={ISSUE_PRIORITY_HINT[priority]}
      data-priority={priority}
      className="font-semibold tabular-nums"
    >
      {ISSUE_PRIORITY_LABELS[priority] ?? priority}
    </Badge>
  );
}

export function AssigneeCell({ user }: { user: IssueUserDto | null }) {
  const t = useT();
  if (!user) {
    return <span className="text-xs text-muted-foreground">
        {t('issues.chips.unassigned')}
      </span>;
  }
  return (
    <span className="flex items-center gap-2">
      <UserAvatar user={user} className="size-6" />
      <span className="truncate text-sm">{user.name}</span>
    </span>
  );
}

export function DueLabel({
  dueAt,
  status,
  className,
}: {
  dueAt: string | null;
  status: IssueStatus;
  className?: string;
}) {
  const t = useT();
  const state = dueState(dueAt, status);
  if (!dueAt || state === 'none') {
    return <span className="text-muted-foreground">—</span>;
  }
  const label = format(new Date(dueAt), 'dd MMM yyyy');
  return (
    <span
      data-due={state}
      className={cn(
        'whitespace-nowrap text-sm',
        state === 'overdue' && 'font-medium text-red-600 dark:text-red-400',
        state === 'soon' && 'font-medium text-amber-600 dark:text-amber-400',
        className,
      )}
    >
      {state === 'overdue'
        ? t('issues.chips.overdue', { date: label, n: daysOverdue(dueAt) })
        : label}
    </span>
  );
}

export function ProgressCell({
  progress,
}: {
  progress: IssueProgressDto | null;
}) {
  if (!progress) return <span className="text-muted-foreground">—</span>;
  const percent =
    progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  return (
    <span className="flex min-w-24 items-center gap-2">
      <Progress value={percent} className="h-1.5 w-14" />
      <span className="text-xs tabular-nums text-muted-foreground">
        {progress.done}/{progress.total}
      </span>
    </span>
  );
}
