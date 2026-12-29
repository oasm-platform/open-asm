import {
  commentsControllerListIssueComments,
  commentsControllerListVulnerabilityComments,
} from '@/services/apis/gen/queries';
import { useInfiniteQuery } from '@tanstack/react-query';

/** What the comments are about. */
export interface CommentSubject {
  type: 'issue' | 'vulnerability';
  id: string;
}

const PAGE_SIZE = 100;

/** Query key of a subject's comments; invalidate it after anything that writes a system comment. */
export const commentThreadQueryKey = (subject: CommentSubject) =>
  ['comments', subject.type, subject.id] as const;

/** Comments of a subject, oldest first; one request for all who ask. */
export const useCommentThread = (subject: CommentSubject) =>
  useInfiniteQuery({
    queryKey: commentThreadQueryKey(subject),
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      (subject.type === 'issue'
        ? commentsControllerListIssueComments
        : commentsControllerListVulnerabilityComments)(
        subject.id,
        { page: pageParam, limit: PAGE_SIZE },
        undefined,
        signal,
      ),
    getNextPageParam: (last) => (last.hasNextPage ? last.page + 1 : undefined),
    enabled: Boolean(subject.id),
  });
