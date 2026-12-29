import { RelativeTime } from '@/components/common/relative-time';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/lib/i18n-dictionary';
import {
  useCommentsControllerDeleteComment,
  useCommentsControllerUpdateComment,
  type CommentResponseDto,
} from '@/services/apis/gen/queries';
import { MoreHorizontal, Pencil, Reply, Trash2 } from 'lucide-react';
import { useRef, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import { TimelineAvatar, TimelineItem } from './timeline';

export function commentErrorMessage(error: unknown, fallback: string) {
  const message = (
    error as { response?: { data?: { message?: unknown } } } | undefined
  )?.response?.data?.message;
  if (Array.isArray(message)) return message.join(', ');
  return typeof message === 'string' && message ? message : fallback;
}

/** What a person wrote, with its menu; its author can edit and delete it. */
export function CommentItem({
  comment,
  own,
  joined,
  composerRef,
  onReply,
  onChanged,
}: {
  comment: CommentResponseDto;
  /** Written by the signed-in user */
  own: boolean;
  joined: boolean;
  /** Box the reply is written in */
  composerRef: RefObject<HTMLTextAreaElement | null>;
  onReply: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  /** Text being edited; null when it is not */
  const [draft, setDraft] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const editRef = useRef<HTMLTextAreaElement>(null);
  /** Text box the chosen menu item leads to; takes the focus as the menu closes */
  const focusNext = useRef<RefObject<HTMLTextAreaElement | null> | null>(null);
  const updateComment = useCommentsControllerUpdateComment();
  const deleteComment = useCommentsControllerDeleteComment();

  const canDelete = own && comment.isCanDelete;
  const edited =
    new Date(comment.updatedAt).getTime() -
      new Date(comment.createdAt).getTime() >
    1000;

  const save = () => {
    const content = draft?.trim();
    if (!content) return;
    updateComment.mutate(
      { id: comment.id, data: { content } },
      {
        onSuccess: () => {
          setDraft(null);
          onChanged();
        },
        onError: (error) =>
          toast.error(
            commentErrorMessage(error, t('components.comments.updateFailed')),
          ),
      },
    );
  };

  const remove = () =>
    deleteComment.mutate(
      { id: comment.id },
      {
        onSuccess: () => {
          setDeleting(false);
          onChanged();
        },
        onError: (error) =>
          toast.error(
            commentErrorMessage(error, t('components.comments.deleteFailed')),
          ),
      },
    );

  return (
    <TimelineItem
      joined={joined}
      marker={<TimelineAvatar user={comment.author} />}
      data-testid="comment-item"
    >
      <div className="min-w-0 flex-1 overflow-hidden rounded-lg border bg-card">
        <div className="flex flex-wrap items-center gap-x-2 border-b border-border bg-muted/50 px-3 py-1 text-sm">
          <span className="font-medium text-foreground">
            {comment.author?.name ?? t('components.comments.unknownUser')}
          </span>
          <span className="text-muted-foreground">
            <RelativeTime value={comment.createdAt} />
            {edited ? ` · ${t('components.comments.edited')}` : ''}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="ml-auto size-7 text-muted-foreground"
                aria-label={t('common.actions')}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(e) => {
                const box = focusNext.current?.current;
                focusNext.current = null;
                if (!box) return;
                e.preventDefault();
                box.focus();
              }}
            >
              <DropdownMenuItem
                onSelect={() => {
                  onReply();
                  focusNext.current = composerRef;
                }}
              >
                <Reply />
                {t('components.comments.reply')}
              </DropdownMenuItem>
              {own && comment.isCanEdit && draft === null && (
                <DropdownMenuItem
                  onSelect={() => {
                    setDraft(comment.content);
                    focusNext.current = editRef;
                  }}
                >
                  <Pencil />
                  {t('components.comments.edit')}
                </DropdownMenuItem>
              )}
              {canDelete && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => setDeleting(true)}
                  >
                    <Trash2 />
                    {t('components.comments.delete')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="flex flex-col gap-1 px-3 py-2.5">
          {comment.repComment && (
            <div className="border-l-2 border-border pl-2 text-sm text-muted-foreground">
              {comment.repComment.deleted ? (
                <em>{t('components.comments.originalDeleted')}</em>
              ) : (
                <>
                  <span className="font-medium">
                    {comment.repComment.author?.name ?? t('common.unknown')}:
                  </span>{' '}
                  {comment.repComment.snippet}
                </>
              )}
            </div>
          )}
          {draft !== null ? (
            <div className="flex flex-col gap-2">
              <Textarea
                ref={editRef}
                aria-label={t('components.comments.editText')}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={3}
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDraft(null)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  size="sm"
                  disabled={!draft.trim() || updateComment.isPending}
                  onClick={save}
                >
                  {t('common.save')}
                </Button>
              </div>
            </div>
          ) : (
            <p className="whitespace-pre-wrap break-words text-[15px]">
              {comment.content}
            </p>
          )}
        </div>
      </div>

      {canDelete && (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={t('components.comments.deleteTitle')}
          description={t('components.comments.deleteDescription')}
          confirmText={t('common.delete')}
          disabled={deleteComment.isPending}
          onConfirm={remove}
        />
      )}
    </TimelineItem>
  );
}
