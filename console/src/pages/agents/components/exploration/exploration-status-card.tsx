import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { ExplorationTaskDto } from '@/services/apis/gen/queries';
import {
  AlertTriangle,
  CheckCircle2,
  CircleSlash,
  Hourglass,
  Loader2,
  Square,
  Target,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { ExplorationCard } from './exploration-card';
import { isExplorationRunning } from './exploration-model';
import type { ConversationExploration } from './use-conversation-exploration';

const STATUS: Record<
  ExplorationTaskDto['status'],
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

export function ExplorationStatusBadge({ status }: { status: ExplorationTaskDto['status'] }) {
  const t = useT();
  // A status this build does not know counts as running, like isExplorationRunning does
  const view = STATUS[status] ?? STATUS.running;
  const Icon = view.icon;
  return (
    <Badge variant="soft" className={cn('gap-1.5 border-transparent', view.className)}>
      <Icon className={cn(view.spin && 'animate-spin')} aria-hidden />
      {t(view.labelKey)}
    </Badge>
  );
}

/**
 * Where the run stands: status, the goal and how many assets it covers, what
 * it has found so far, and the stop button. A finished run says why it ended.
 */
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

  return (
    <ExplorationCard
      title={t('agents.exploration.card.status')}
      loading={loading}
      skeletonRows={4}
      testId="exploration-status-card"
      meta={task ? <ExplorationStatusBadge status={task.status} /> : undefined}
    >
      {task && (
        <div className="space-y-3">
          <div className="flex items-start gap-2.5 text-sm" data-testid="exploration-goal">
            <Target className="mt-0.5 size-4 shrink-0 text-violet-500" aria-hidden />
            <p className="min-w-0 break-words">{task.goal}</p>
          </div>
          <dl className="grid grid-cols-3 gap-2 text-center">
            {(
              [
                ['agents.exploration.counts.facts', task.counts.facts],
                ['agents.exploration.counts.candidates', task.counts.candidates.open],
                ['agents.exploration.counts.findings', task.counts.findings],
              ] as const
            ).map(([key, value]) => (
              <div key={key} className="rounded-lg bg-muted/50 px-2 py-1.5">
                <dd className="text-base font-semibold tabular-nums">{value}</dd>
                <dt className="text-[11px] text-muted-foreground">{t(key)}</dt>
              </div>
            ))}
          </dl>
          <p className="text-xs text-muted-foreground tabular-nums">
            {t('agents.exploration.counts.candidateDetail', {
              confirmed: task.counts.candidates.confirmed,
              ruledOut: task.counts.candidates.ruledOut,
            })}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {task.scopeSize === null
                ? t('agents.exploration.scope.workspace')
                : t('agents.exploration.scope.assets', { count: task.scopeSize })}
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
        </div>
      )}
    </ExplorationCard>
  );
}
