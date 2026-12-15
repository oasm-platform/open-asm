import { useLiveEvents } from '@/hooks/use-live-events';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import {
  agentExplorationControllerAddExplorationHint,
  agentExplorationControllerGetExploration,
  agentExplorationControllerGetExplorationCoverage,
  agentExplorationControllerGetExplorationGraph,
  agentExplorationControllerStopExploration,
  type ExplorationCoverageRowDto,
  type ExplorationGraphEdgeDto,
  type ExplorationGraphNodeDto,
  type ExplorationSnapshotDto,
} from '@/services/apis/gen/queries';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** Sent by `/events/stream` to the conversation owner only, when the graph or the task changed. */
export const EXPLORATION_UPDATED = 'agent.exploration.updated';
/** Sent the same way when a run asks the operator something. */
export const OPERATOR_QUESTION = 'agent.operator.question';
/** The API's largest graph page */
export const GRAPH_PAGE_SIZE = 200;
/** The API's largest coverage page, in assets (rows) */
export const COVERAGE_PAGE_SIZE = 100;
/** A busy exploration changes the graph every few seconds; one reload per window is enough. */
const LIVE_RELOAD_MS = 1_000;

/**
 * All queries share this prefix, so one invalidation reloads the snapshot, every
 * loaded graph page and the coverage matrix. The workspace is in the key because the routes read
 * it from a header: another workspace's data must never show under it.
 */
const explorationPrefix = (
  workspaceId: string | null | undefined,
  conversationId: string | undefined,
) => ['agents', 'exploration', workspaceId, conversationId] as const;

export const explorationSnapshotKey = (
  workspaceId: string | null | undefined,
  conversationId: string | undefined,
) => [...explorationPrefix(workspaceId, conversationId), 'snapshot'] as const;

export const explorationGraphKey = (
  workspaceId: string | null | undefined,
  conversationId: string | undefined,
) => [...explorationPrefix(workspaceId, conversationId), 'graph'] as const;

/** Reloads the exploration of a conversation (a `data-exploration-updated` part, a live event, a mutation) */
export function invalidateExploration(
  queryClient: QueryClient,
  workspaceId: string | null | undefined,
  conversationId: string | undefined,
) {
  if (!conversationId) return;
  void queryClient.invalidateQueries({
    queryKey: explorationPrefix(workspaceId, conversationId),
  });
}

export const explorationCoverageKey = (
  workspaceId: string | null | undefined,
  conversationId: string | undefined,
) => [...explorationPrefix(workspaceId, conversationId), 'coverage'] as const;

const NO_NODES: ExplorationGraphNodeDto[] = [];
const NO_ROWS: ExplorationCoverageRowDto[] = [];
const NO_SPECIALISTS: string[] = [];
const NO_EDGES: ExplorationGraphEdgeDto[] = [];

/**
 * The exploration of a conversation: its snapshot (status, goal, counts, the
 * questions waiting for you), the actions on it, its graph and its coverage
 * matrix (which specialist ran on which asset).
 *
 * Nothing polls. The snapshot reloads when the chat stream carries a
 * `data-exploration-updated` or `data-operator-question*` part (see
 * `useAgentChat`), and on the owner-only live events when no stream is open
 * (throttled, with a trailing reload so the last change of a burst shows).
 *
 * `graphEnabled` and `coverageEnabled` load the graph and the matrix only
 * while their cards are on screen.
 */
export function useConversationExploration(
  conversationId: string | undefined,
  {
    graphEnabled = false,
    coverageEnabled = false,
  }: { graphEnabled?: boolean; coverageEnabled?: boolean } = {},
) {
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  const queryClient = useQueryClient();
  const enabled = !!selectedWorkspaceId && !!conversationId;

  const snapshot = useQuery<ExplorationSnapshotDto>({
    queryKey: explorationSnapshotKey(selectedWorkspaceId, conversationId),
    queryFn: ({ signal }) =>
      agentExplorationControllerGetExploration(
        conversationId as string,
        undefined,
        signal,
      ),
    enabled,
  });

  const graphQuery = useInfiniteQuery({
    queryKey: explorationGraphKey(selectedWorkspaceId, conversationId),
    queryFn: ({ pageParam, signal }) =>
      agentExplorationControllerGetExplorationGraph(
        conversationId as string,
        { page: pageParam, limit: GRAPH_PAGE_SIZE },
        undefined,
        signal,
      ),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasNextPage ? last.page + 1 : undefined),
    // Nothing to draw before a task exists
    enabled: enabled && graphEnabled && !!snapshot.data?.task,
  });

  const graph = useMemo(() => {
    const pages = graphQuery.data?.pages;
    if (!pages) return { nodes: NO_NODES, edges: NO_EDGES, total: 0 };
    const edges = new Map<string, ExplorationGraphEdgeDto>();
    for (const page of pages) {
      for (const edge of page.edges) {
        edges.set(`${edge.fromId}>${edge.toId}:${edge.kind}`, edge);
      }
    }
    return {
      nodes: pages.flatMap((page) => page.nodes),
      edges: [...edges.values()],
      total: pages[pages.length - 1]?.total ?? 0,
    };
  }, [graphQuery.data]);

  const coverageQuery = useInfiniteQuery({
    queryKey: explorationCoverageKey(selectedWorkspaceId, conversationId),
    queryFn: ({ pageParam, signal }) =>
      agentExplorationControllerGetExplorationCoverage(
        conversationId as string,
        { page: pageParam, limit: COVERAGE_PAGE_SIZE },
        undefined,
        signal,
      ),
    initialPageParam: 1,
    // The matrix has no `hasNextPage`: a full page may be followed by more
    getNextPageParam: (last) =>
      last.page * COVERAGE_PAGE_SIZE < last.total ? last.page + 1 : undefined,
    // Nothing to show before a task exists
    enabled: enabled && coverageEnabled && !!snapshot.data?.task,
  });

  const coverage = useMemo(() => {
    const pages = coverageQuery.data?.pages;
    if (!pages) return { specialists: NO_SPECIALISTS, rows: NO_ROWS, total: 0 };
    return {
      // The columns are the same on every page: the specialists of the task
      specialists: pages[0].specialists,
      rows: pages.flatMap((page) => page.rows),
      total: pages[pages.length - 1]?.total ?? 0,
    };
  }, [coverageQuery.data]);

  const lastReload = useRef(0);
  const pendingReload = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    lastReload.current = 0;
    return () => {
      clearTimeout(pendingReload.current);
      pendingReload.current = undefined;
    };
  }, [selectedWorkspaceId, conversationId]);

  useLiveEvents([EXPLORATION_UPDATED, OPERATOR_QUESTION], (event) => {
    if (!enabled || event.resourceId !== conversationId) return;
    if (pendingReload.current) return;
    const reload = () => {
      pendingReload.current = undefined;
      lastReload.current = Date.now();
      invalidateExploration(queryClient, selectedWorkspaceId, conversationId);
    };
    const wait = lastReload.current + LIVE_RELOAD_MS - Date.now();
    if (wait > 0) pendingReload.current = setTimeout(reload, wait);
    else reload();
  });

  const refresh = () =>
    invalidateExploration(queryClient, selectedWorkspaceId, conversationId);

  // The worker clears a question after it receives the answer, which can be a
  // moment after the answer is accepted (more so when it runs on another API
  // instance), so a reload right then may still list it. Questions answered
  // here are hidden until they are gone from the server. Only ids are kept.
  const [answeredIds, setAnsweredIds] = useState<ReadonlySet<string>>(new Set());
  const markAnswered = useCallback(
    (questionId: string) => {
      setAnsweredIds((previous) => new Set(previous).add(questionId));
      invalidateExploration(queryClient, selectedWorkspaceId, conversationId);
    },
    [queryClient, selectedWorkspaceId, conversationId],
  );
  // Ids the server no longer lists (answered and cleared, or another
  // conversation's) are dropped, so the set cannot outgrow the open questions
  useEffect(() => {
    const open = snapshot.data?.pendingQuestions;
    if (!open) return;
    setAnsweredIds((previous) => {
      if (previous.size === 0) return previous;
      const stillOpen = new Set(open.map((question) => question.id));
      const kept = [...previous].filter((id) => stillOpen.has(id));
      return kept.length === previous.size ? previous : new Set(kept);
    });
  }, [snapshot.data]);
  const pendingQuestions = useMemo(
    () =>
      (snapshot.data?.pendingQuestions ?? []).filter(
        (question) => !answeredIds.has(question.id),
      ),
    [snapshot.data, answeredIds],
  );

  const stop = useMutation({
    mutationFn: () =>
      agentExplorationControllerStopExploration(conversationId as string),
    onSuccess: refresh,
  });
  const addHint = useMutation({
    mutationFn: (text: string) =>
      agentExplorationControllerAddExplorationHint(conversationId as string, {
        text,
      }),
    onSuccess: refresh,
  });

  return {
    snapshot,
    task: snapshot.data?.task ?? null,
    /** Questions waiting for your answer, without the ones you just answered */
    pendingQuestions,
    markAnswered,
    graph,
    graphQuery,
    coverage,
    coverageQuery,
    stop,
    addHint,
    refresh,
  };
}

export type ConversationExploration = ReturnType<
  typeof useConversationExploration
>;
