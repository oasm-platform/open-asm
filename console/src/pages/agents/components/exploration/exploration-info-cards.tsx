import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type {
  ExplorationIntentDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';
import {
  CheckCircle2,
  Circle,
  CircleDashed,
  CircleSlash,
  Compass,
  ListChecks,
  Loader2,
  MinusCircle,
  Radar,
  Send,
  Target,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ExplorationCard } from './exploration-card';
import {
  groupIntents,
  isExplorationRunning,
  parsePlannerTodos,
  type FrontierGroup,
  type PlannerTodo,
} from './exploration-model';
import type { ConversationExploration } from './use-conversation-exploration';

export function ExplorationGoalCard({
  task,
  loading,
}: {
  task: ExplorationTaskDto | null;
  loading: boolean;
}) {
  const t = useT();
  return (
    <ExplorationCard
      title={t('agents.exploration.card.goal')}
      loading={loading}
      skeletonRows={2}
      testId="exploration-goal-card"
    >
      {task && (
        <div className="flex items-start gap-2.5 text-sm">
          <Target className="mt-0.5 size-4 shrink-0 text-violet-500" aria-hidden />
          <p className="min-w-0 break-words">{task.goal}</p>
        </div>
      )}
      {task && (
        <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
          {(
            [
              ['agents.exploration.counts.facts', task.counts.facts],
              ['agents.exploration.counts.findings', task.counts.findings],
              ['agents.exploration.counts.hints', task.counts.hints],
            ] as const
          ).map(([key, value]) => (
            <div key={key} className="rounded-lg bg-muted/50 px-2 py-1.5">
              <dd className="text-base font-semibold tabular-nums">{value}</dd>
              <dt className="text-[11px] text-muted-foreground">{t(key)}</dt>
            </div>
          ))}
        </dl>
      )}
    </ExplorationCard>
  );
}

const INTENT_STATUS: Record<string, { icon: typeof Circle; className: string; labelKey?: string }> = {
  open: { icon: CircleDashed, className: 'text-muted-foreground' },
  claimed: { icon: Loader2, className: 'text-sky-500 animate-spin' },
  done: { icon: CheckCircle2, className: 'text-emerald-500' },
  failed: {
    icon: XCircle,
    className: 'text-destructive',
    labelKey: 'agents.exploration.frontier.failed',
  },
  cancelled: {
    icon: CircleSlash,
    className: 'text-muted-foreground',
    labelKey: 'agents.exploration.frontier.cancelled',
  },
};

function IntentRow({ intent }: { intent: ExplorationIntentDto }) {
  const t = useT();
  const view = INTENT_STATUS[intent.status] ?? INTENT_STATUS.open;
  const Icon = view.icon;
  return (
    <li className="flex items-start gap-2 rounded-lg px-1.5 py-1 text-sm">
      <Icon className={cn('mt-0.5 size-4 shrink-0', view.className)} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="break-words">{intent.title}</p>
        <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {view.labelKey && <span>{t(view.labelKey)}</span>}
          {intent.attempts > 1 && (
            <span>{t('agents.exploration.frontier.attempts', { count: intent.attempts })}</span>
          )}
        </p>
      </div>
    </li>
  );
}

const GROUPS: Array<{ group: FrontierGroup; labelKey: string }> = [
  { group: 'open', labelKey: 'agents.exploration.frontier.open' },
  { group: 'claimed', labelKey: 'agents.exploration.frontier.claimed' },
  { group: 'done', labelKey: 'agents.exploration.frontier.done' },
];

/** The planner's intents: open, claimed by a worker, and done */
export function ExplorationFrontierCard({
  task,
  loading,
}: {
  task: ExplorationTaskDto | null;
  loading: boolean;
}) {
  const t = useT();
  const intents = task?.intents ?? [];
  const groups = groupIntents(intents);
  return (
    <ExplorationCard
      title={t('agents.exploration.card.frontier')}
      loading={loading}
      skeletonRows={3}
      testId="exploration-frontier-card"
      meta={
        task
          ? `${groups.open.length} / ${groups.claimed.length} / ${groups.done.length}`
          : undefined
      }
      empty={
        intents.length === 0
          ? {
              icon: Compass,
              title: t('agents.exploration.frontier.emptyTitle'),
              description: t('agents.exploration.frontier.emptyDescription'),
            }
          : null
      }
    >
      <div className="space-y-3">
        {GROUPS.map(({ group, labelKey }) => (
          <div key={group} data-testid={`frontier-${group}`}>
            <p className="mb-1 flex items-center justify-between px-1.5 text-xs font-medium text-muted-foreground">
              <span>{t(labelKey)}</span>
              <span className="tabular-nums">{groups[group].length}</span>
            </p>
            {groups[group].length > 0 ? (
              <ul>
                {groups[group].map((intent) => (
                  <IntentRow key={intent.id} intent={intent} />
                ))}
              </ul>
            ) : (
              <p className="px-1.5 text-xs text-muted-foreground/70">
                {t('agents.exploration.frontier.none')}
              </p>
            )}
          </div>
        ))}
      </div>
    </ExplorationCard>
  );
}

const TODO_STATUS: Record<
  PlannerTodo['status'],
  { icon: typeof Circle; className: string; labelKey: string }
> = {
  pending: {
    icon: Circle,
    className: 'text-muted-foreground/50',
    labelKey: 'agents.exploration.todos.status.pending',
  },
  in_progress: {
    icon: Loader2,
    className: 'text-sky-500 animate-spin',
    labelKey: 'agents.exploration.todos.status.inProgress',
  },
  done: {
    icon: CheckCircle2,
    className: 'text-emerald-500',
    labelKey: 'agents.exploration.todos.status.done',
  },
  dropped: {
    icon: MinusCircle,
    className: 'text-muted-foreground/50',
    labelKey: 'agents.exploration.todos.status.dropped',
  },
};

export function ExplorationTodosCard({
  task,
  loading,
}: {
  task: ExplorationTaskDto | null;
  loading: boolean;
}) {
  const t = useT();
  const todos = parsePlannerTodos(task?.plannerTodos);
  const finished = todos.filter((todo) => todo.status === 'done').length;
  return (
    <ExplorationCard
      title={t('agents.exploration.card.todos')}
      loading={loading}
      skeletonRows={3}
      testId="exploration-todos-card"
      meta={todos.length > 0 ? `${finished}/${todos.length}` : undefined}
      empty={
        todos.length === 0
          ? {
              icon: ListChecks,
              title: t('agents.exploration.todos.emptyTitle'),
              description: t('agents.exploration.todos.emptyDescription'),
            }
          : null
      }
    >
      <ul className="space-y-0.5">
        {todos.map((todo, index) => {
          const view = TODO_STATUS[todo.status];
          const Icon = view.icon;
          return (
            <li key={index} className="flex items-start gap-2 rounded-lg px-1.5 py-1 text-sm">
              <Icon className={cn('mt-0.5 size-4 shrink-0', view.className)} aria-hidden />
              <span
                className={cn(
                  'min-w-0 break-words',
                  (todo.status === 'done' || todo.status === 'dropped') &&
                    'text-muted-foreground line-through',
                )}
              >
                <span className="sr-only">{t(view.labelKey)}: </span>
                {todo.title}
              </span>
            </li>
          );
        })}
      </ul>
    </ExplorationCard>
  );
}

export function ExplorationCoverageCard({
  task,
  loading,
}: {
  task: ExplorationTaskDto | null;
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
        <div className="space-y-1.5">
          <Progress value={percent} aria-label={t('agents.exploration.card.coverage')} className="h-1.5" />
          <p className="text-xs text-muted-foreground tabular-nums">
            {t('agents.exploration.coverage.summary', {
              anchored: coverage.anchoredAssets,
              total: coverage.totalAssets,
            })}
          </p>
        </div>
      )}
    </ExplorationCard>
  );
}

/** Steering for the planner; it is only read while the exploration runs */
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
  const { addHint } = exploration;
  const running = isExplorationRunning(task);
  const trimmed = text.trim();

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
      loading={loading}
      skeletonRows={2}
      testId="exploration-hint-card"
    >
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
    </ExplorationCard>
  );
}
