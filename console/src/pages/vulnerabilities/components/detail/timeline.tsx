import {
  Timeline,
  TIMELINE_TONES as TONES,
  TimelineEvent,
  TimelineSkeleton,
  type TimelineEventData,
  type TimelineEventView,
} from '@/components/timeline/timeline';
import {
  DETECTION_STATUS_LABELS,
  DISMISS_REASON_LABELS,
  labelOf,
  SOURCE_CHANNEL_LABELS,
} from '@/components/vulnerabilities/lifecycle';
import { formatDate } from '@/lib/date-locale';
import { t, useT } from '@/lib/i18n-dictionary';
import type {
  DismissReason,
  VulnerabilityTimelineEventDto,
} from '@/services/apis/gen/queries';
import {
  Activity,
  ArrowRight,
  BadgeCheck,
  BellOff,
  BellRing,
  CheckCheck,
  CheckCircle2,
  CirclePlus,
  ClipboardList,
  GitMerge,
  History,
  Hourglass,
  Radar,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { ConversationLink, RunLink } from './links';

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const statusLabel = (s?: string | null) =>
  s ? labelOf(DETECTION_STATUS_LABELS, s) : '?';

/** Why version matching changed a potential finding (core-api CloseReason, the match itself, and a merged proposal). */
const POTENTIAL_REASONS = new Set([
  'version_match',
  'version_changed',
  'cve_data_changed',
  'mapping_removed',
  'not_detected',
  'confirmed_by_scanner',
  'confirmed_by_review',
  'distribution_package',
  'service_removed',
  'potential_findings_disabled',
]);

/** Icon, colour and wording of one timeline event. */
export function describeEvent(
  e: VulnerabilityTimelineEventDto,
): TimelineEventView {
  const data = (e.data ?? {}) as Record<string, unknown>;
  const quote = (v: unknown) =>
    str(v) ? <q className="italic">{str(v)}</q> : undefined;
  switch (e.type) {
    case 'detected':
      return {
        icon: Radar,
        tone: TONES.primary,
        title: t('vulnerabilities.tl.firstDetected'),
      };
    case 'status_changed': {
      const to = e.toStatus ?? '';
      const title = `${statusLabel(e.fromStatus)} → ${statusLabel(to)}`;
      const reason = POTENTIAL_REASONS.has(String(data.reason))
        ? t(`vulnerabilities.tl.potential.${String(data.reason)}`)
        : data.reason === 'not_detected_by_covering_scan'
          ? `${t('vulnerabilities.tl.noLongerReported')}${data.fixClaimVerified ? t('vulnerabilities.tl.fixClaimVerified') : ''}`
          : data.reason === 'detected_by_scan'
            ? t('vulnerabilities.tl.reportedAgain')
            : undefined;
      if (to === 'fixed')
        return { icon: CheckCircle2, tone: TONES.green, title, detail: reason };
      if (to === 'resurfaced')
        return { icon: RotateCcw, tone: TONES.pink, title, detail: reason };
      if (to === 'active')
        return { icon: Activity, tone: TONES.cyan, title, detail: reason };
      return { icon: ArrowRight, tone: TONES.muted, title, detail: reason };
    }
    case 'fix_claimed':
      return {
        icon: Wrench,
        tone: TONES.green,
        title: t('vulnerabilities.tl.markedFixed'),
        detail:
          quote(data.note) ??
          (data.verification === 'not_verifiable_by_scan'
            ? t('vulnerabilities.tl.noScanCovers')
            : t('vulnerabilities.tl.nextScanVerifies')),
      };
    case 'dismissed': {
      const reason = str(data.reason) as DismissReason | undefined;
      const until = str(data.expiresAt);
      return {
        icon: reason === 'risk_accepted' ? ShieldCheck : BellOff,
        tone: TONES.amber,
        title: `${t('vulnerabilities.tl.dismissed', {
          reason: reason
            ? labelOf(DISMISS_REASON_LABELS, reason)
            : t('vulnerabilities.tl.unknownReason'),
        })}${until ? t('vulnerabilities.hero.until', { date: formatDate(until, 'dd MMM yyyy') }) : ''}`,
        detail: quote(data.comment),
      };
    }
    case 'reopened':
      return {
        icon: BellRing,
        tone: TONES.primary,
        title: t('vulnerabilities.tl.reopened'),
      };
    case 'risk_expired':
      return {
        icon: Hourglass,
        tone: TONES.amber,
        title: t('vulnerabilities.tl.riskExpired'),
        detail: quote(data.comment),
      };
    case 'proposed':
      return {
        icon: Sparkles,
        tone: TONES.amber,
        title: `${t('vulnerabilities.tl.proposedByAi')}${str(data.agentName) ? ` · ${str(data.agentName)}` : ''}`,
        detail: <ConversationLink id={str(data.agentConversationId)} />,
      };
    case 'approved':
      return {
        icon: CheckCheck,
        tone: TONES.green,
        title: `${t('vulnerabilities.tl.approved')}${str(data.severity) ? t('vulnerabilities.tl.approvedAs', { severity: str(data.severity)! }) : ''}${str(data.proposedSeverity) ? t('vulnerabilities.tl.proposedSeverity', { severity: str(data.proposedSeverity)! }) : ''}`,
        detail: quote(data.note),
      };
    case 'rejected':
      return {
        icon: XCircle,
        tone: TONES.red,
        title: t('vulnerabilities.tl.rejected'),
        detail: quote(data.note),
      };
    case 'merged':
      return {
        icon: GitMerge,
        tone: TONES.violet,
        title: `${t('vulnerabilities.tl.mergedProposal')}${str(data.proposalName) ? ` "${str(data.proposalName)}"` : ''}`,
        detail:
          typeof data.movedSources === 'number'
            ? t('vulnerabilities.tl.sourcesMoved', { n: data.movedSources })
            : undefined,
      };
    case 'verified_by_ai':
      return {
        icon: BadgeCheck,
        tone: TONES.violet,
        title: `${t('vulnerabilities.tl.verifiedByAi')}${str(data.agentName) ? ` · ${str(data.agentName)}` : ''}`,
        detail: <ConversationLink id={str(data.agentConversationId)} />,
      };
    case 'issue_linked': {
      const no = data.issueNo ?? data.no;
      return {
        icon: ClipboardList,
        tone: TONES.primary,
        title: `${t('vulnerabilities.tl.linkedToIssue')}${typeof no === 'number' || typeof no === 'string' ? ` #${no}` : ''}`,
      };
    }
    case 'created': {
      const channel = labelOf(SOURCE_CHANNEL_LABELS, str(data.channel) ?? '');
      return {
        icon: CirclePlus,
        tone: TONES.cyan,
        title: data.mergedIntoExisting
          ? t('vulnerabilities.tl.reportedVia', { channel })
          : t('vulnerabilities.tl.createdVia', { channel }),
        detail: quote(data.clientName),
      };
    }
    default:
      return { icon: History, tone: TONES.muted, title: String(e.type) };
  }
}

/** An event of a finding, as a timeline shows it. */
export const toTimelineEvent = (
  e: VulnerabilityTimelineEventDto,
): TimelineEventData => ({
  ...describeEvent(e),
  id: e.id,
  type: e.type,
  at: e.occurredAt,
  actor: e.actor?.name ?? t('vulnerabilities.tl.system'),
  source: e.jobHistoryId ? <RunLink id={e.jobHistoryId} /> : undefined,
});

/** What happened to a proposal, newest first; a finding's page has it together with the comments. */
export function VulnerabilityTimeline({
  events,
  isLoading,
}: {
  events?: VulnerabilityTimelineEventDto[];
  isLoading?: boolean;
}) {
  const tr = useT();
  if (isLoading) return <TimelineSkeleton />;
  if (!events?.length) {
    return (
      <div className="py-10 text-center text-sm text-muted-foreground">
        <History className="mx-auto mb-2 size-6" />
        {tr('vulnerabilities.tl.noEvents')}
      </div>
    );
  }
  return (
    <Timeline aria-label={tr('vulnerabilities.tl.aria')}>
      {events.map((e, i) => (
        <TimelineEvent
          key={e.id}
          event={toTimelineEvent(e)}
          joined={i < events.length - 1}
        />
      ))}
    </Timeline>
  );
}
