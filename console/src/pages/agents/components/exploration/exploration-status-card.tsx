import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { ExplorationTaskDto } from '@/services/apis/gen/queries';
import {
  AlertTriangle,
  CheckCircle2,
  CircleSlash,
  Hourglass,
  Loader2,
  Play,
  Square,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ExplorationCard } from './exploration-card';
import {
  budgetMeters,
  compactNumber,
  isExplorationRunning,
  type BudgetMeter,
} from './exploration-model';
import type { ConversationExploration } from './use-conversation-exploration';

const STATUS: Record<
  string,
  { labelKey: string; icon: LucideIcon; className: string; spin?: boolean }
> = {
  running: {
    labelKey: 'agents.exploration.status.running',
    icon: Loader2,
    className: 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
    spin: true,
  },
  proven: {
    labelKey: 'agents.exploration.status.proven',
    icon: CheckCircle2,
    className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  },
  exhausted: {
    labelKey: 'agents.exploration.status.exhausted',
    icon: Hourglass,
    className: 'bg-muted text-muted-foreground',
  },
  budget_exhausted: {
    labelKey: 'agents.exploration.status.budgetExhausted',
    icon: Wallet,
    className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  },
  stopped: {
    labelKey: 'agents.exploration.status.stopped',
    icon: CircleSlash,
    className: 'bg-muted text-muted-foreground',
  },
  failed: {
    labelKey: 'agents.exploration.status.failed',
    icon: AlertTriangle,
    className: 'bg-destructive/10 text-destructive',
  },
};

export function ExplorationStatusBadge({ status }: { status: string }) {
  const t = useT();
  const view = STATUS[status] ?? STATUS.stopped;
  const Icon = view.icon;
  return (
    <Badge variant="soft" className={cn('gap-1.5 border-transparent', view.className)}>
      <Icon className={cn(view.spin && 'animate-spin')} aria-hidden />
      {t(view.labelKey)}
    </Badge>
  );
}

function BudgetBar({ label, meter }: { label: string; meter: BudgetMeter }) {
  const t = useT();
  const hot = meter.percent >= 90;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums">
          {t('agents.exploration.budget.of', {
            used: compactNumber(meter.used),
            limit: compactNumber(meter.limit),
          })}
        </span>
      </div>
      <Progress
        value={meter.percent}
        aria-label={label}
        className={cn('h-1.5', hot && 'bg-destructive/20 [&>*]:bg-destructive')}
      />
    </div>
  );
}

/** Goal to start with, optional: the API falls back to the conversation's */
export function StartExplorationForm({
  exploration,
  compact = false,
}: {
  exploration: ConversationExploration;
  compact?: boolean;
}) {
  const t = useT();
  const [goal, setGoal] = useState('');
  const { engineEnabled, start } = exploration;
  const trimmed = goal.trim();
  // The API refuses goals under 5 characters
  const goalValid = trimmed === '' || trimmed.length >= 5;

  const submit = () => {
    if (!engineEnabled || !goalValid || start.isPending) return;
    start.mutate(trimmed || undefined, {
      onSuccess: () => setGoal(''),
      onError: () => toast.error(t('agents.exploration.start.failed')),
    });
  };

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="space-y-1">
        <label
          htmlFor="exploration-goal"
          className="text-xs font-medium text-muted-foreground"
        >
          {t('agents.exploration.start.goalLabel')}
        </label>
        <Input
          id="exploration-goal"
          value={goal}
          maxLength={500}
          disabled={!engineEnabled || start.isPending}
          aria-invalid={!goalValid || undefined}
          onChange={(event) => setGoal(event.target.value)}
          placeholder={t('agents.exploration.start.goalPlaceholder')}
        />
      </div>
      <Button
        type="submit"
        size="sm"
        className={cn(!compact && 'w-full')}
        disabled={!engineEnabled || !goalValid || start.isPending}
      >
        {start.isPending ? <Loader2 className="animate-spin" /> : <Play />}
        {compact
          ? t('agents.exploration.start.again')
          : t('agents.exploration.start.button')}
      </Button>
      {!engineEnabled && (
        <p className="text-xs text-muted-foreground" role="note">
          {t('agents.exploration.start.engineOff')}
        </p>
      )}
    </form>
  );
}

/** Status, budget, and the stop button; a finished run says why it ended */
export function ExplorationStatusCard({
  task,
  exploration,
  loading,
}: {
  task: ExplorationTaskDto | null;
  exploration: ConversationExploration;
  loading: boolean;
}) {
  const t = useT();
  const { stop } = exploration;
  const running = isExplorationRunning(task);
  const meters = task ? budgetMeters(task) : null;

  return (
    <ExplorationCard
      title={t('agents.exploration.card.status')}
      loading={loading}
      skeletonRows={4}
      testId="exploration-status-card"
      meta={task ? <ExplorationStatusBadge status={task.status} /> : undefined}
    >
      {task && meters && (
        <div className="space-y-3">
          <div className="space-y-2.5">
            <BudgetBar label={t('agents.exploration.budget.tokens')} meter={meters.tokens} />
            <BudgetBar label={t('agents.exploration.budget.turns')} meter={meters.turns} />
            <BudgetBar label={t('agents.exploration.budget.rounds')} meter={meters.rounds} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {t('agents.exploration.workers', { count: task.maxWorkers })}
            </span>
            {running && (
              <ConfirmDialog
                title={t('agents.exploration.stop.title')}
                description={t('agents.exploration.stop.description')}
                confirmText={t('agents.exploration.stop.button')}
                onConfirm={() =>
                  stop.mutate(undefined, {
                    onError: () => toast.error(t('agents.exploration.stop.failed')),
                  })
                }
                trigger={
                  <Button size="sm" variant="outline" disabled={stop.isPending}>
                    {stop.isPending ? <Loader2 className="animate-spin" /> : <Square />}
                    {t('agents.exploration.stop.button')}
                  </Button>
                }
              />
            )}
          </div>
          {!running && task.endReason && (
            <p className="text-xs text-muted-foreground">
              {t('agents.exploration.endReason', { reason: task.endReason })}
            </p>
          )}
          {task.stagnation.length > 0 && (
            <p className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              {t('agents.exploration.stagnation', {
                directions: task.stagnation.join(', '),
              })}
            </p>
          )}
        </div>
      )}
    </ExplorationCard>
  );
}
