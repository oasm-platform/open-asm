import {
  TIMELINE_TONES,
  type TimelineEventView,
} from '@/components/timeline/timeline';
import type { CommentResponseDto } from '@/services/apis/gen/queries';
import {
  Activity,
  CheckCircle2,
  CircleDot,
  CircleSlash,
  Hourglass,
  RotateCcw,
} from 'lucide-react';
import {
  ISSUE_RESOLUTION_LABELS,
  ISSUE_STATUS_LABELS,
  type IssueStatus,
} from '../issue-utils';

const STATUS_LOOK: Record<
  IssueStatus,
  Pick<TimelineEventView, 'icon' | 'tone'>
> = {
  open: { icon: CircleDot, tone: TIMELINE_TONES.primary },
  in_progress: { icon: Hourglass, tone: TIMELINE_TONES.amber },
  resolved: { icon: CheckCircle2, tone: TIMELINE_TONES.green },
  closed: { icon: CircleSlash, tone: TIMELINE_TONES.muted },
};

/** Look of the automation's own texts, by the kind of comment core-api gives them. */
const AUTOMATIC_LOOK: Partial<
  Record<CommentResponseDto['type'], Pick<TimelineEventView, 'icon' | 'tone'>>
> = {
  open: { icon: RotateCcw, tone: TIMELINE_TONES.pink },
  closed: STATUS_LOOK.resolved,
};

/** Text of a status change (core-api IssuesService.changeStatus): statuses, resolution, note. */
const STATUS_CHANGE =
  /^Status changed from (\w+) to (\w+)(?: \((\w+)\))?(?:: ([\s\S]+))?$/;

const labelIn = (map: Record<string, string>, value: string) =>
  Object.hasOwn(map, value) ? map[value] : undefined;

/**
 * Wording and icon of a comment the system wrote on an issue. It is stored as
 * an English sentence; a status change is read back from it, to show it like
 * the ones of a finding. Any other text is shown as it is.
 */
export function describeIssueActivity(
  comment: Pick<CommentResponseDto, 'type' | 'content'>,
): TimelineEventView {
  const [, from, to, resolution, note] =
    STATUS_CHANGE.exec(comment.content) ?? [];
  const fromLabel = from && labelIn(ISSUE_STATUS_LABELS, from);
  const toLabel = to && labelIn(ISSUE_STATUS_LABELS, to);
  if (fromLabel && toLabel) {
    return {
      ...STATUS_LOOK[to as IssueStatus],
      title: `${fromLabel} → ${toLabel}${
        resolution
          ? ` · ${labelIn(ISSUE_RESOLUTION_LABELS, resolution) ?? resolution}`
          : ''
      }`,
      detail: note && <q className="italic">{note}</q>,
    };
  }
  return {
    icon: Activity,
    tone: TIMELINE_TONES.muted,
    ...AUTOMATIC_LOOK[comment.type],
    title: comment.content,
  };
}
