import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type {
  ExplorationCoverageCellDto,
  ExplorationGraphNodeDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';
import {
  AlertOctagon,
  CheckCircle2,
  CircleDashed,
  CircleDot,
  Grid3x3,
  Loader2,
  MessageSquareText,
  Radar,
  Send,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ExplorationCard } from './exploration-card';
import {
  COVERAGE_STATUSES,
  coverageCellCounts,
  isExplorationRunning,
  splitHints,
} from './exploration-model';
import type { ConversationExploration } from './use-conversation-exploration';

interface CellView {
  icon: LucideIcon;
  className: string;
  /** Dictionary key of the status name */
  labelKey: string;
}

/** How a cell of the matrix looks, by what the specialist did on the asset */
const CELL_STATUS: Record<ExplorationCoverageCellDto['status'], CellView> = {
  not_run: {
    icon: CircleDashed,
    className: 'text-muted-foreground/40',
    labelKey: 'agents.exploration.coverage.status.notRun',
  },
  running: {
    icon: Loader2,
    className: 'text-sky-500 animate-spin',
    labelKey: 'agents.exploration.coverage.status.running',
  },
  done: {
    icon: CheckCircle2,
    className: 'text-emerald-500',
    labelKey: 'agents.exploration.coverage.status.done',
  },
  partial: {
    icon: CircleDot,
    className: 'text-amber-500',
    labelKey: 'agents.exploration.coverage.status.partial',
  },
  blocked: {
    icon: AlertOctagon,
    className: 'text-destructive',
    labelKey: 'agents.exploration.coverage.status.blocked',
  },
};

function CoverageMatrix({ exploration }: { exploration: ConversationExploration }) {
  const t = useT();
  const { coverage, coverageQuery } = exploration;
  const counts = coverageCellCounts(coverage.rows);
  const failed = coverageQuery.isError && coverage.rows.length === 0;

  if (coverageQuery.isPending && coverageQuery.fetchStatus !== 'idle') {
    return (
      <div className="h-16 animate-pulse rounded-lg bg-muted/50" data-testid="coverage-matrix-loading" />
    );
  }
  if (failed || coverage.rows.length === 0 || coverage.specialists.length === 0) {
    return (
      <div
        data-testid="coverage-matrix-empty"
        className="flex flex-col items-center gap-1.5 px-2 py-4 text-center"
      >
        <Grid3x3 className="size-4 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">{t('agents.exploration.coverage.matrixEmptyTitle')}</p>
        <p className="text-xs text-muted-foreground">
          {failed
            ? t('agents.exploration.loadFailed')
            : t('agents.exploration.coverage.matrixEmptyDescription')}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="coverage-matrix" className="space-y-2">
      <ul className="flex flex-wrap gap-x-3 gap-y-1" aria-label={t('agents.exploration.coverage.legend')}>
        {COVERAGE_STATUSES.map((status) => {
          const view = CELL_STATUS[status];
          return (
            <li
              key={status}
              className={cn(
                'flex items-center gap-1 text-[11px] text-muted-foreground',
                counts[status] === 0 && 'opacity-50',
              )}
            >
              {/* Only work that is going on spins: with none, a spinner reads as a stuck run */}
              <view.icon
                className={cn('size-3', view.className, counts[status] === 0 && 'animate-none')}
                aria-hidden
              />
              {t(view.labelKey)}
              <span className="tabular-nums">{counts[status]}</span>
            </li>
          );
        })}
      </ul>
      <div className="max-h-72 overflow-auto rounded-lg border">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 z-10 bg-card">
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-10 bg-card px-2 py-1.5 text-left font-medium text-muted-foreground"
              >
                {t('agents.exploration.coverage.asset')}
              </th>
              {coverage.specialists.map((specialist) => (
                <th
                  key={specialist}
                  scope="col"
                  className="px-2 py-1.5 text-center font-medium text-muted-foreground"
                >
                  <span className="block max-w-24 truncate" title={specialist}>
                    @{specialist}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {coverage.rows.map((row) => (
              <tr key={row.assetId} className="border-t">
                <th
                  scope="row"
                  className="sticky left-0 bg-card px-2 py-1.5 text-left font-normal"
                >
                  <span className="block max-w-40 truncate" title={row.assetName}>
                    {row.assetName}
                  </span>
                </th>
                {row.cells.map((cell) => {
                  const view = CELL_STATUS[cell.status];
                  const detail = t('agents.exploration.coverage.cell', {
                    facts: cell.facts,
                    candidates: cell.candidates,
                    findings: cell.findings,
                  });
                  return (
                    <td
                      key={cell.specialist}
                      data-status={cell.status}
                      className="px-2 py-1.5 text-center"
                      title={`${t(view.labelKey)} · ${detail}`}
                    >
                      <view.icon
                        className={cn('mx-auto size-4', view.className)}
                        aria-hidden
                      />
                      <span className="sr-only">
                        {`${t(view.labelKey)}, ${detail}`}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground tabular-nums">
          {t('agents.exploration.coverage.shown', {
            shown: coverage.rows.length,
            total: coverage.total,
          })}
        </p>
        {coverageQuery.hasNextPage && (
          <Button
            size="sm"
            variant="outline"
            disabled={coverageQuery.isFetchingNextPage}
            onClick={() => void coverageQuery.fetchNextPage()}
          >
            {coverageQuery.isFetchingNextPage && <Loader2 className="animate-spin" />}
            {t('agents.exploration.coverage.loadMore')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** How much of the scope the run reached, and which specialist ran on which asset */
export function ExplorationCoverageCard({
  task,
  exploration,
  loading,
}: {
  task: ExplorationTaskDto | null;
  exploration: ConversationExploration;
  loading: boolean;
}) {
  const t = useT();
  const coverage = task?.coverage;
  const percent = coverage ? Math.round(coverage.ratio * 100) : 0;
  return (
    <ExplorationCard
      title={t('agents.exploration.card.coverage')}
      loading={loading}
      skeletonRows={2}
      testId="exploration-coverage-card"
      meta={coverage && coverage.totalAssets > 0 ? `${percent}%` : undefined}
      empty={
        !coverage || coverage.totalAssets === 0
          ? {
              icon: Radar,
              title: t('agents.exploration.coverage.emptyTitle'),
              description: t('agents.exploration.coverage.emptyDescription'),
            }
          : null
      }
    >
      {coverage && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Progress
              value={percent}
              aria-label={t('agents.exploration.card.coverage')}
              className="h-1.5"
            />
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('agents.exploration.coverage.summary', {
                anchored: coverage.anchoredAssets,
                total: coverage.totalAssets,
              })}
            </p>
          </div>
          <CoverageMatrix exploration={exploration} />
        </div>
      )}
    </ExplorationCard>
  );
}

function HintList({
  title,
  hints,
  testId,
}: {
  title: string;
  hints: readonly ExplorationGraphNodeDto[];
  testId: string;
}) {
  if (hints.length === 0) return null;
  return (
    <div data-testid={testId}>
      <p className="mb-1 flex items-center justify-between text-xs font-medium text-muted-foreground">
        <span>{title}</span>
        <span className="tabular-nums">{hints.length}</span>
      </p>
      <ul className="space-y-0.5">
        {hints.map((hint) => (
          <li key={hint.id} className="flex items-start gap-2 rounded-lg px-1.5 py-1 text-sm">
            <MessageSquareText
              className="mt-0.5 size-4 shrink-0 text-amber-500"
              aria-hidden
            />
            <span className="min-w-0 break-words">{hint.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * What you told the run, the open questions its subagents left, and a form
 * for a new hint. The agent reads a hint before it dispatches the next run, so
 * the form is only open while the exploration runs.
 */
export function ExplorationHintCard({
  task,
  exploration,
  loading,
}: {
  task: ExplorationTaskDto | null;
  exploration: ConversationExploration;
  loading: boolean;
}) {
  const t = useT();
  const [text, setText] = useState('');
  const { addHint, graph, graphQuery } = exploration;
  const running = isExplorationRunning(task);
  const trimmed = text.trim();
  const hints = splitHints(graph.nodes);
  // The hints are read from the graph: wait for its first page, and say so
  // when later pages are not loaded
  const loadingGraph = graphQuery.isPending && graphQuery.fetchStatus !== 'idle';

  const submit = () => {
    if (!trimmed || !running || addHint.isPending) return;
    addHint.mutate(trimmed, {
      onSuccess: () => {
        setText('');
        toast.success(t('agents.exploration.hint.sent'));
      },
      onError: () => toast.error(t('agents.exploration.hint.failed')),
    });
  };

  return (
    <ExplorationCard
      title={t('agents.exploration.card.hint')}
      loading={loading || loadingGraph}
      skeletonRows={2}
      testId="exploration-hint-card"
    >
      <div className="space-y-3">
        <HintList
          title={t('agents.exploration.hint.operatorTitle')}
          hints={hints.operator}
          testId="hints-operator"
        />
        <HintList
          title={t('agents.exploration.hint.subagentTitle')}
          hints={hints.subagent}
          testId="hints-subagent"
        />
        {graphQuery.hasNextPage && (
          <p className="text-xs text-muted-foreground" data-testid="hints-partial">
            {t('agents.exploration.hint.partial')}
          </p>
        )}
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Textarea
            value={text}
            rows={3}
            maxLength={2000}
            disabled={!running || addHint.isPending}
            aria-label={t('agents.exploration.hint.label')}
            className="min-h-20 w-full resize-y"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Ctrl/Cmd+Enter sends, like the chat input
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              {running
                ? t('agents.exploration.hint.help')
                : t('agents.exploration.hint.ended')}
            </p>
            <Button
              type="submit"
              size="sm"
              disabled={!running || !trimmed || addHint.isPending}
            >
              {addHint.isPending ? <Loader2 className="animate-spin" /> : <Send />}
              {t('agents.exploration.hint.send')}
            </Button>
          </div>
        </form>
      </div>
    </ExplorationCard>
  );
}
