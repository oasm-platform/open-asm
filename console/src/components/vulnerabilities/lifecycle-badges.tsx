import { Badge } from '@/components/ui/badge';
import type { BadgeTone } from '@/components/ui/badge-tones';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import { Link } from '@tanstack/react-router';
import { Clock, PauseCircle } from 'lucide-react';
import {
  DETECTION_STATUS_LABELS,
  REVIEW_STATUS_LABELS,
  daysUntil,
  labelOf,
} from './lifecycle';

export { SeverityBadge } from '@/components/ui/severity-badge';

const DETECTION_TONES: Record<string, BadgeTone> = {
  new: 'primary',
  active: 'cyan',
  fixed: 'success',
  resurfaced: 'pink',
};

const REVIEW_TONES: Record<string, BadgeTone> = {
  pending_review: 'warning',
  approved: 'success',
  rejected: 'neutral',
};

/** Detection lifecycle chip: new, active, fixed, resurfaced. */
export function DetectionStatusBadge({
  status,
  className,
}: {
  status?: string | null;
  className?: string;
}) {
  useT(); // re-render on language change
  if (!status) return null;
  return (
    <Badge
      tone={DETECTION_TONES[status] ?? 'neutral'}
      shape="pill"
      className={className}
      data-status={status}
    >
      {labelOf(DETECTION_STATUS_LABELS, status)}
    </Badge>
  );
}

/** Says that a finding is only derived from a detected version, or that its CVE is exploited or easy to exploit. */
export function CveFlagBadges({
  isPotential,
  isKnownExploited,
  hasPublicExploit,
}: {
  isPotential: boolean;
  isKnownExploited?: boolean;
  hasPublicExploit?: boolean;
}) {
  const t = useT();
  return (
    <>
      {isKnownExploited && (
        <Badge tone="danger" className="shrink-0" title={t('vulnerabilities.cve.kevTitle')}>
          {t('vulnerabilities.flag.kev')}
        </Badge>
      )}
      {/* Known exploitation says more */}
      {hasPublicExploit && !isKnownExploited && (
        <Badge tone="warning" className="shrink-0" title={t('vulnerabilities.flag.exploitHint')}>
          {t('vulnerabilities.flag.exploit')}
        </Badge>
      )}
      {isPotential && (
        <Badge tone="neutral" appearance="outline" className="shrink-0" title={t('vulnerabilities.flag.potentialHint')}>
          {t('vulnerabilities.flag.potential')}
        </Badge>
      )}
    </>
  );
}

/** Review chip of an AI proposal: pending review, approved, rejected. */
export function ReviewStatusBadge({
  status,
  className,
}: {
  status?: string | null;
  className?: string;
}) {
  useT(); // re-render on language change
  if (!status) return null;
  return (
    <Badge
      tone={REVIEW_TONES[status] ?? 'neutral'}
      shape="pill"
      className={className}
      data-status={status}
    >
      {labelOf(REVIEW_STATUS_LABELS, status)}
    </Badge>
  );
}

/** States in which an SLA no longer runs. */
const CLOSED_STATUSES = new Set(['fixed', 'resolved', 'closed', 'rejected']);
/** States in which an SLA is on hold. */
const PAUSED_STATUSES = new Set(['paused', 'risk_accepted']);

/**
 * SLA deadline as text: "due in 5 days", "due today", "3 days overdue",
 * "paused" (risk accepted), or a dash when there is none or it is closed.
 */
export function SlaDue({
  dueAt,
  status,
  paused,
  className,
}: {
  dueAt?: string | null;
  /** Detection or issue status; 'paused' / 'risk_accepted' pause it, fixed/resolved/closed end it. */
  status?: string | null;
  paused?: boolean;
  className?: string;
}) {
  const t = useT();
  if (paused || (status && PAUSED_STATUSES.has(status))) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1 text-xs text-muted-foreground',
          className,
        )}
      >
        <PauseCircle className="size-3" />
        {t('vulnerabilities.sla.paused')}
      </span>
    );
  }
  if (!dueAt || (status && CLOSED_STATUSES.has(status))) {
    return <span className={cn('text-muted-foreground', className)}>—</span>;
  }
  const days = daysUntil(dueAt);
  const label =
    days < 0
      ? t('vulnerabilities.sla.overdue', { count: -days })
      : days === 0
        ? t('vulnerabilities.sla.dueToday')
        : t('vulnerabilities.sla.dueIn', { count: days });
  const tone =
    days < 0
      ? 'text-red-600 dark:text-red-400 font-medium'
      : days <= 3
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-muted-foreground';
  return (
    <span
      className={cn('inline-flex items-center gap-1 text-xs', tone, className)}
      title={new Date(dueAt).toLocaleDateString()}
    >
      <Clock className="size-3" />
      {label}
    </span>
  );
}

/** `#12`, linking to the issue. */
export function IssueRefLink({
  issue,
  className,
}: {
  issue: { id: string; no: number };
  className?: string;
}) {
  return (
    <Link
      to="/issues/$id"
      params={{ id: issue.id }}
      className={cn('text-sm font-medium text-primary hover:underline', className)}
      onClick={(e) => e.stopPropagation()}
    >
      #{issue.no}
    </Link>
  );
}
