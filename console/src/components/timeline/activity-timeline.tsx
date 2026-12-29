import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/lib/i18n-dictionary';
import {
  useCommentsControllerCreateIssueComment,
  useCommentsControllerCreateVulnerabilityComment,
  type CommentResponseDto,
} from '@/services/apis/gen/queries';
import { useSession } from '@/utils/authClient';
import { useQueryClient } from '@tanstack/react-query';
import { Activity, Reply, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { commentErrorMessage, CommentItem } from './comment-item';
import {
  Timeline,
  TIMELINE_TONES,
  TimelineAvatar,
  TimelineEvent,
  TimelineSkeleton,
  type TimelineEventData,
  type TimelineEventView,
} from './timeline';
import {
  commentThreadQueryKey,
  useCommentThread,
  type CommentSubject,
} from './use-comment-thread';

type Entry =
  | { at: number; event: TimelineEventData }
  | { at: number; comment: CommentResponseDto };

/** A comment the system wrote, as the text it has. */
const describePlain = (comment: CommentResponseDto): TimelineEventView => ({
  icon: Activity,
  tone: TIMELINE_TONES.muted,
  title: comment.content,
});

/**
 * Everything that happened to an issue or a finding and everything people said
 * about it, in one line, with a box at its end to say more.
 *
 * - Oldest first, whatever the kind: events, system comments, comments.
 * - A comment the system wrote is an event, not a comment.
 * - While newer comments are not loaded yet, the events after the last loaded
 *   one wait for them: shown now, they would stand before older comments.
 * - The line runs down to the comment box, unless something is missing in
 *   between (more to load, or a failed request).
 * - With nothing to show there is only the comment box.
 *
 * `./timeline` has how each entry looks.
 */
export function ActivityTimeline({
  subject,
  label,
  events = [],
  eventsLoading = false,
  eventsError = false,
  describeSystemComment = describePlain,
}: {
  subject: CommentSubject;
  /** Accessible name of the list */
  label: string;
  /** Events the subject records apart from its comments */
  events?: TimelineEventData[];
  eventsLoading?: boolean;
  eventsError?: boolean;
  /** Wording and icon of the comments the system wrote */
  describeSystemComment?: (comment: CommentResponseDto) => TimelineEventView;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const query = useCommentThread(subject);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState('');
  const [replyToId, setReplyToId] = useState<string | null>(null);
  const createIssueComment = useCommentsControllerCreateIssueComment();
  const createVulnComment = useCommentsControllerCreateVulnerabilityComment();
  const creating = createIssueComment.isPending || createVulnComment.isPending;

  const time = (value: string) => new Date(value).getTime();
  const comments = query.data?.pages.flatMap((page) => page.data) ?? [];
  // Gone once that comment is deleted
  const replyTo = comments.find(({ id }) => id === replyToId);
  const last = comments.at(-1);
  const until = query.hasNextPage && last ? time(last.createdAt) : Infinity;
  const entries: Entry[] = [
    ...events
      .map((event) => ({ at: time(event.at), event }))
      .filter(({ at }) => at <= until),
    ...comments.map((comment) =>
      comment.type === 'content'
        ? { at: time(comment.createdAt), comment }
        : {
            at: time(comment.createdAt),
            event: {
              ...describeSystemComment(comment),
              id: comment.id,
              type: comment.type,
              at: comment.createdAt,
              actor:
                comment.author?.name ?? t('components.comments.unknownUser'),
            },
          },
    ),
  ].sort((a, b) => a.at - b.at);
  const loading = query.isLoading || eventsLoading;
  const complete = !query.hasNextPage && !query.isError && !eventsError;

  const refresh = () =>
    void queryClient.invalidateQueries({
      queryKey: commentThreadQueryKey(subject),
    });

  const submit = () => {
    const content = draft.trim();
    if (!content || creating) return;
    const data = {
      content,
      ...(replyTo ? { repCommentId: replyTo.id } : {}),
    };
    const callbacks = {
      onSuccess: () => {
        setDraft('');
        setReplyToId(null);
        refresh();
      },
      onError: (error: unknown) =>
        toast.error(
          commentErrorMessage(error, t('components.comments.postFailed')),
        ),
    };
    if (subject.type === 'issue') {
      createIssueComment.mutate({ issueId: subject.id, data }, callbacks);
    } else {
      createVulnComment.mutate(
        { vulnerabilityId: subject.id, data },
        callbacks,
      );
    }
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-5"
      data-testid="activity-timeline"
    >
      {loading && <TimelineSkeleton />}
      {!loading && entries.length > 0 && (
        <Timeline aria-label={label}>
          {entries.map((entry, index) => {
            const joined = complete || index < entries.length - 1;
            return 'event' in entry ? (
              <TimelineEvent
                key={entry.event.id}
                event={entry.event}
                joined={joined}
              />
            ) : (
              <CommentItem
                key={entry.comment.id}
                comment={entry.comment}
                own={
                  Boolean(session?.user?.id) &&
                  entry.comment.author?.id === session?.user?.id
                }
                joined={joined}
                composerRef={composerRef}
                onReply={() => setReplyToId(entry.comment.id)}
                onChanged={refresh}
              />
            );
          })}
        </Timeline>
      )}

      {eventsError && (
        <p className="text-sm text-destructive">
          {t('common.somethingWentWrong')}
        </p>
      )}
      {query.isError && (
        <p className="text-sm text-destructive">
          {t('components.comments.loadFailed')}
        </p>
      )}

      {query.hasNextPage && (
        <Button
          variant="outline"
          size="sm"
          className="self-center"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('components.comments.loadMore')}
        </Button>
      )}

      <div className="flex gap-3">
        <TimelineAvatar user={session?.user} />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {replyTo && (
            <div className="flex items-center gap-2 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
              <Reply className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                {t('components.comments.replyingTo')}{' '}
                <span className="font-medium">
                  {replyTo.author?.name ??
                    t('components.comments.commentFallback')}
                </span>
                : {replyTo.content}
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="size-5"
                aria-label={t('components.comments.cancelReply')}
                onClick={() => setReplyToId(null)}
              >
                <X className="size-3" />
              </Button>
            </div>
          )}
          <Textarea
            ref={composerRef}
            aria-label={t('components.comments.comment')}
            placeholder={t('components.comments.placeholder')}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
            }}
            rows={3}
          />
          <div className="flex justify-end">
            <Button
              size="sm"
              disabled={!draft.trim() || creating}
              onClick={submit}
            >
              {t('components.comments.comment')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
