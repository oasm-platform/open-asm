import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import {
  useAgentsControllerGetConversationWorkflow,
  type SubagentResponseDto,
} from '@/services/apis/gen/queries';
import {
  Compass,
  ListChecks,
  MessageCircleQuestion,
  Network,
  RefreshCw,
} from 'lucide-react';
import { useMemo } from 'react';
import { AgentTodoPanel, type AgentTodoItem } from '../agent-todo-panel';
import { AgentWorkflowPanel } from '../agent-workflow-panel';
import { SidePanelSection } from '../side-panel-layout';
import {
  isSubagentActive,
  stepTitleBySubagent,
  SubagentsPanel,
} from '../subagents-panel';
import { ExplorationCard } from './exploration-card';
import { ExplorationGraphCard } from './exploration-graph-card';
import {
  ExplorationCoverageCard,
  ExplorationHintCard,
} from './exploration-info-cards';
import { ExplorationStatusCard } from './exploration-status-card';
import type { ConversationExploration } from './use-conversation-exploration';

/** The tab before anything ran: what it is (the agent starts one by itself) */
function EmptyExploration() {
  const t = useT();
  return (
    <div className="space-y-5" data-testid="exploration-empty">
      <div className="flex flex-col items-center gap-3 px-6 pt-10 text-center">
        <div className="rounded-xl bg-muted p-3 ring-1 ring-border">
          <Compass className="size-5 text-muted-foreground" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium">
            {t('agents.exploration.empty.title')}
          </p>
          <p className="text-sm text-muted-foreground">
            {t('agents.exploration.empty.description')}
          </p>
        </div>
      </div>
    </div>
  );
}

/** The conversation's todos, the one list there is (the agent keeps it with its todo tools) */
function TodosSection({
  todos,
  goal,
}: {
  todos: AgentTodoItem[];
  /** Pinned above the list, when the exploration's own goal is not shown */
  goal: string | null | undefined;
}) {
  const t = useT();
  const completed = todos.filter((todo) => todo.status === 'completed').length;
  return (
    <ExplorationCard
      title={t('agents.exploration.card.todos')}
      testId="exploration-todos-card"
      meta={todos.length > 0 ? `${completed}/${todos.length}` : undefined}
      empty={
        todos.length === 0 && !goal
          ? {
              icon: ListChecks,
              title: t('agents.exploration.todos.emptyTitle'),
              description: t('agents.exploration.todos.emptyDescription'),
            }
          : null
      }
    >
      <AgentTodoPanel todos={todos} goal={goal} collapsible={false} embedded />
    </ExplorationCard>
  );
}

/**
 * The subagent runs and how they connect. Each run shows its specialist and
 * the todo it serves; the workflow below it draws the same runs by todo.
 */
function SubagentsSection({
  subagents,
  todos,
  conversationId,
}: {
  subagents: SubagentResponseDto[];
  todos: AgentTodoItem[];
  conversationId: string | undefined;
}) {
  const t = useT();
  const running = subagents.filter(isSubagentActive).length;
  // Same query as the workflow below: one request serves both
  const workflow = useAgentsControllerGetConversationWorkflow(
    conversationId ?? '',
    {
      query: { enabled: !!conversationId, refetchOnWindowFocus: false },
    },
  );
  const stepTitles = useMemo(
    () => stepTitleBySubagent(workflow.data),
    [workflow.data],
  );
  // What tells the workflow to reload: a todo or a run changed
  const planVersion = useMemo(
    () => todos.map((todo) => `${todo.id}:${todo.status}`).join(','),
    [todos],
  );
  return (
    <ExplorationCard
      title={t('agents.exploration.card.subagents')}
      testId="exploration-subagents-card"
      meta={
        running > 0
          ? t('agents.subagents.runningCount', { count: running })
          : t('agents.subagents.doneCount', { count: subagents.length })
      }
      empty={
        subagents.length === 0
          ? {
              icon: Network,
              title: t('agents.exploration.subagents.emptyTitle'),
              description: t('agents.exploration.subagents.emptyDescription'),
            }
          : null
      }
    >
      <div className="space-y-4">
        <SubagentsPanel
          subagents={subagents}
          conversationId={conversationId}
          stepTitles={stepTitles}
          collapsible={false}
        />
        {conversationId && (
          <SidePanelSection title={t('agents.sidePanel.tabs.workflow')}>
            <AgentWorkflowPanel
              conversationId={conversationId}
              subagents={subagents}
              planVersion={planVersion}
            />
          </SidePanelSection>
        )}
      </div>
    </ExplorationCard>
  );
}

interface ExplorationPanelProps {
  exploration: ConversationExploration;
  /** The conversation's todos and goal, from the chat */
  todos?: AgentTodoItem[];
  goal?: string | null;
  /** The conversation's subagent runs, kept current by the chat stream */
  subagents?: SubagentResponseDto[];
  conversationId?: string;
}

const NO_TODOS: AgentTodoItem[] = [];
const NO_SUBAGENTS: SubagentResponseDto[] = [];

/**
 * The one tab for a run of the agent, top to bottom: the question waiting for
 * you, status and goal, the graph the runs built, the subagents, the todos,
 * your hints, and how much of the scope each specialist covered. Every card
 * folds, so a long run stays navigable. Everything
 * reloads from the live signals (see `useConversationExploration`), nothing
 * polls.
 */
export function ExplorationPanel({
  exploration,
  todos = NO_TODOS,
  goal,
  subagents = NO_SUBAGENTS,
  conversationId,
}: ExplorationPanelProps) {
  const t = useT();
  const { snapshot, task, pendingQuestions } = exploration;
  const subagentNames = useMemo(
    () => new Map(subagents.map((subagent) => [subagent.id, subagent.name])),
    [subagents],
  );

  // Every exploration card shows its own skeleton until the snapshot arrives
  const loading = snapshot.isPending;
  const hasConversationWork =
    todos.length > 0 || !!goal || subagents.length > 0;

  if (snapshot.isError && !snapshot.data && !hasConversationWork) {
    return (
      <div
        className="rounded-xl border border-dashed p-6 text-center"
        role="alert"
      >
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
  if (
    !loading &&
    !task &&
    !hasConversationWork &&
    pendingQuestions.length === 0
  ) {
    return <EmptyExploration />;
  }

  const showExploration = loading || !!task;
  return (
    <div
      className="space-y-3"
      data-testid={loading ? 'exploration-loading' : 'exploration-panel'}
    >
      {pendingQuestions.length > 0 && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
        >
          <MessageCircleQuestion
            className="mt-0.5 size-4 shrink-0 text-amber-500"
            aria-hidden
          />
          <div className="min-w-0">
            <p>{t('agents.exploration.question.notice')}</p>
            <p className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
              {pendingQuestions[0].question}
            </p>
          </div>
        </div>
      )}
      {showExploration && (
        <ExplorationStatusCard
          task={task}
          exploration={exploration}
          loading={loading}
        />
      )}
      {/* The graph is what the run builds: right under its status */}
      {showExploration && (
        <ExplorationGraphCard
          task={task}
          exploration={exploration}
          loading={loading}
          subagentNames={subagentNames}
        />
      )}
      {subagents.length > 0 && (
        <SubagentsSection
          subagents={subagents}
          todos={todos}
          conversationId={conversationId}
        />
      )}
      {/* The exploration's goal is in the status card: pinned once, not twice */}
      <TodosSection todos={todos} goal={task ? undefined : goal} />
      {showExploration && (
        <>
          <ExplorationHintCard
            task={task}
            exploration={exploration}
            loading={loading}
          />
          <ExplorationCoverageCard
            task={task}
            exploration={exploration}
            loading={loading}
          />
        </>
      )}
    </div>
  );
}
