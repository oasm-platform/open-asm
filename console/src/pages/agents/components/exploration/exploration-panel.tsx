import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import { Compass, MessageCircleQuestion, RefreshCw } from 'lucide-react';
import { ExplorationGraphCard } from './exploration-graph-card';
import {
  ExplorationCoverageCard,
  ExplorationFrontierCard,
  ExplorationGoalCard,
  ExplorationHintCard,
  ExplorationTodosCard,
} from './exploration-info-cards';
import {
  ExplorationStatusCard,
  StartExplorationForm,
} from './exploration-status-card';
import { isExplorationRunning } from './exploration-model';
import type { ConversationExploration } from './use-conversation-exploration';

/** The tab before any exploration ran: what it is, and how to start one */
function EmptyExploration({ exploration }: { exploration: ConversationExploration }) {
  const t = useT();
  return (
    <div className="space-y-5" data-testid="exploration-empty">
      <div className="flex flex-col items-center gap-3 px-6 pt-10 text-center">
        <div className="rounded-xl bg-muted p-3 ring-1 ring-border">
          <Compass className="size-5 text-muted-foreground" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium">{t('agents.exploration.empty.title')}</p>
          <p className="text-sm text-muted-foreground">
            {t('agents.exploration.empty.description')}
          </p>
        </div>
      </div>
      <StartExplorationForm exploration={exploration} />
    </div>
  );
}

/**
 * The Exploration tab of the side panel: where the run stands (status,
 * budget, goal), what is left to do (frontier, planner checklist), how much
 * of the scope it reached, and the graph it built. Everything reloads from
 * the live signals (see `useConversationExploration`), nothing polls.
 */
export function ExplorationPanel({
  exploration,
}: {
  exploration: ConversationExploration;
}) {
  const t = useT();
  const { snapshot, task, pendingQuestions } = exploration;

  if (snapshot.isError && !snapshot.data) {
    return (
      <div className="rounded-xl border border-dashed p-6 text-center" role="alert">
        <p className="text-sm text-muted-foreground">
          {t('agents.exploration.loadFailed')}
        </p>
        <Button
          size="sm"
          variant="outline"
          className="mt-3"
          onClick={() => void snapshot.refetch()}
        >
          <RefreshCw />
          {t('agents.settings.retry')}
        </Button>
      </div>
    );
  }
  // Every card shows its own skeleton until the snapshot arrives
  const loading = snapshot.isPending;
  if (!loading && !task) return <EmptyExploration exploration={exploration} />;

  return (
    <div className="space-y-3" data-testid={loading ? 'exploration-loading' : 'exploration-panel'}>
      {pendingQuestions.length > 0 && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
        >
          <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden />
          <div className="min-w-0">
            <p>{t('agents.exploration.question.notice')}</p>
            <p className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
              {pendingQuestions[0].question}
            </p>
          </div>
        </div>
      )}
      <ExplorationStatusCard task={task} exploration={exploration} loading={loading} />
      <ExplorationGoalCard task={task} loading={loading} />
      <ExplorationFrontierCard task={task} loading={loading} />
      <ExplorationTodosCard task={task} loading={loading} />
      <ExplorationCoverageCard task={task} loading={loading} />
      <ExplorationGraphCard task={task} exploration={exploration} loading={loading} />
      <ExplorationHintCard task={task} exploration={exploration} loading={loading} />
      {!loading && !isExplorationRunning(task) && <StartExplorationForm exploration={exploration} compact />}
    </div>
  );
}
