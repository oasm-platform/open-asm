import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import {
  SubagentResponseDtoStatus,
  type SubagentResponseDto,
  type WorkflowResponseDto,
} from '@/services/apis/gen/queries';
import {
  CheckCircle2,
  ChevronDown,
  Clock,
  Loader2,
  Network,
  XCircle,
} from 'lucide-react';
import { memo, useEffect, useState } from 'react';
import { SIDE_PANEL_ROW } from './side-panel-layout';
import { SubagentTranscript } from './subagent-transcript';
import { formatDuration } from './turn-stats-panel';
import { useT } from '@/lib/i18n-dictionary';

/** How often the run time of running subagents ticks (local clock only). */
export const SUBAGENTS_TICK_MS = 1_000;

export const isSubagentActive = (s: SubagentResponseDto) =>
  s.status === SubagentResponseDtoStatus.pending ||
  s.status === SubagentResponseDtoStatus.in_progress;

/**
 * The todo each run serves, by run id: a workflow node names its todo with
 * `stepId`, and the todo's own text is what the row shows. A run with no todo
 * (or one that is gone) is left out.
 */
export function stepTitleBySubagent(
  workflow: Pick<WorkflowResponseDto, 'steps' | 'nodes'> | undefined,
): Map<string, string> {
  const titles = new Map<string, string>();
  if (!workflow) return titles;
  const steps = new Map(workflow.steps.map((step) => [step.id, step.content]));
  for (const node of workflow.nodes) {
    const title = node.stepId ? steps.get(node.stepId) : undefined;
    if (title) titles.set(node.id, title);
  }
  return titles;
}

export interface SubagentStatusView {
  /** Dictionary key of the status name */
  labelKey: string;
  icon: typeof Clock;
  className: string;
}

export const SUBAGENT_STATUS: Record<
  SubagentResponseDto['status'],
  SubagentStatusView
> = {
  pending: {
    labelKey: 'agents.subagents.status.pending',
    icon: Clock,
    className: 'text-muted-foreground',
  },
  in_progress: {
    labelKey: 'agents.subagents.status.running',
    icon: Loader2,
    className: 'text-sky-500 animate-spin',
  },
  completed: {
    labelKey: 'agents.subagents.status.done',
    icon: CheckCircle2,
    className: 'text-emerald-500',
  },
  failed: {
    labelKey: 'agents.subagents.status.failed',
    icon: XCircle,
    className: 'text-destructive',
  },
  cancelled: {
    labelKey: 'agents.subagents.status.cancelled',
    icon: XCircle,
    className: 'text-muted-foreground',
  },
};

/** Run time so far (running) or in total (finished). */
function elapsed(s: SubagentResponseDto, now: number): number | null {
  if (!s.startedAt) return null;
  const end = s.completedAt ? new Date(s.completedAt).getTime() : now;
  return Math.max(0, end - new Date(s.startedAt).getTime());
}

/** One subagent; opens in place to its transcript once it can load one. */
function SubagentRow({
  subagent,
  now,
  conversationId,
  embedded,
  stepTitle,
}: {
  subagent: SubagentResponseDto;
  now: number;
  conversationId?: string;
  /** The todo this run serves */
  stepTitle?: string;
  /** Side panel row: text-sm name and a size-4 icon, like the other tabs */
  embedded: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const status = SUBAGENT_STATUS[subagent.status];
  const Icon = status.icon;
  const time = elapsed(subagent, now);
  const running = isSubagentActive(subagent);

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn(
        // Each run is its own card: an open transcript stays inside its row
        embedded &&
          'overflow-hidden rounded-xl border bg-card/40 transition-colors',
        embedded && running && 'border-sky-500/40',
        embedded && open && 'bg-card',
      )}
    >
      <CollapsibleTrigger
        disabled={!conversationId}
        className={cn(
          'w-full text-left transition-colors hover:bg-muted/60 cursor-pointer disabled:cursor-default',
          embedded
            ? SIDE_PANEL_ROW
            : 'flex items-start gap-2 rounded-lg px-2 py-1.5',
          // A running row stands out from the finished ones
          running && 'bg-sky-500/5',
        )}
      >
        <Icon
          className={cn(
            'mt-0.5 shrink-0',
            embedded ? 'size-4' : 'size-3.5',
            status.className,
          )}
          aria-label={t(status.labelKey)}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium text-foreground">
              @{subagent.name}
            </span>
            <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
              {time === null ? t(status.labelKey) : formatDuration(time)}
            </span>
            {conversationId && (
              <ChevronDown
                className={cn(
                  'size-4 shrink-0 text-muted-foreground transition-transform duration-200',
                  !open && '-rotate-90',
                )}
              />
            )}
          </div>
          {stepTitle && (
            <p className="mt-0.5 line-clamp-1 w-fit max-w-full rounded-md bg-sky-500/10 px-1.5 py-0.5 text-xs font-medium text-sky-600 dark:text-sky-400">
              {t('agents.subagents.serves', { todo: stepTitle })}
            </p>
          )}
          <p
            className={cn(
              'mt-0.5 text-xs text-muted-foreground',
              open ? 'line-clamp-none' : 'line-clamp-2',
            )}
          >
            {subagent.task}
          </p>
        </div>
      </CollapsibleTrigger>
      {conversationId && (
        <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
          {/* Lined up with the row's text, past its status icon */}
          <div
            className={cn(
              embedded ? 'border-t px-3 py-3' : 'pt-2 pr-2 pb-4 pl-7.5',
            )}
          >
            <SubagentTranscript
              subagent={subagent}
              conversationId={conversationId}
            />
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

const PROGRESS_SEGMENTS: Array<{
  status: SubagentResponseDto['status'];
  className: string;
}> = [
  { status: 'completed', className: 'bg-emerald-500' },
  { status: 'in_progress', className: 'bg-sky-500 animate-pulse' },
  { status: 'pending', className: 'bg-muted-foreground/30' },
  { status: 'failed', className: 'bg-destructive' },
  { status: 'cancelled', className: 'bg-muted-foreground/50' },
];

/** The runs at a glance: one bar, a segment per status, in proportion */
function SubagentProgress({ subagents }: { subagents: SubagentResponseDto[] }) {
  const t = useT();
  const done = subagents.filter((s) => s.status === 'completed').length;
  return (
    <div
      role="progressbar"
      aria-label={t('agents.subagents.title')}
      aria-valuemin={0}
      aria-valuemax={subagents.length}
      aria-valuenow={done}
      className="flex h-1.5 gap-0.5 overflow-hidden rounded-full"
    >
      {PROGRESS_SEGMENTS.map(({ status, className }) => {
        const count = subagents.filter((s) => s.status === status).length;
        return count > 0 ? (
          <span key={status} className={className} style={{ flex: count }} />
        ) : null;
      })}
    </div>
  );
}

interface SubagentsPanelProps {
  /** From the conversation detail, kept current by the chat stream */
  subagents: SubagentResponseDto[];
  /** Lets a picked subagent load its transcript */
  conversationId?: string;
  /** The todo each run serves, by run id (see `stepTitleBySubagent`) */
  stepTitles?: ReadonlyMap<string, string>;
  /**
   * False lays it out for a side panel tab, which already names it: no card
   * and no header to fold it, just the rows, uncapped. Default true
   */
  collapsible?: boolean;
  className?: string;
}

/** Background subagents of the conversation; each opens in place. */
export const SubagentsPanel = memo(function SubagentsPanel({
  subagents,
  conversationId,
  stepTitles,
  collapsible = true,
  className,
}: SubagentsPanelProps) {
  const t = useT();
  const [open, setOpen] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const running = subagents.filter(isSubagentActive).length;

  // Ticks the elapsed time of running subagents
  useEffect(() => {
    if (running === 0) return;
    const timer = setInterval(() => setNow(Date.now()), SUBAGENTS_TICK_MS);
    return () => clearInterval(timer);
  }, [running]);

  if (subagents.length === 0) return null;

  const list = (
    <div
      className={cn(
        collapsible ? 'space-y-0.5' : 'space-y-2',
        collapsible && 'max-h-72 overflow-y-auto px-1.5 pb-1.5',
      )}
    >
      {!collapsible && <SubagentProgress subagents={subagents} />}
      {subagents.map((s) => (
        <SubagentRow
          key={s.id}
          subagent={s}
          now={now}
          conversationId={conversationId}
          embedded={!collapsible}
          stepTitle={stepTitles?.get(s.id)}
        />
      ))}
    </div>
  );

  return (
    // Inside a tab the tab is the frame: no card around the list
    <div
      className={cn(
        collapsible &&
          'shrink-0 overflow-hidden rounded-xl border bg-card text-xs shadow-xs',
        className,
      )}
    >
      {collapsible ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2.5 text-sm font-medium text-foreground cursor-pointer">
            <Network className="size-4 text-muted-foreground" />
            <span>{t('agents.subagents.title')}</span>
            <ChevronDown
              className={cn(
                'size-3.5 text-muted-foreground transition-transform',
                !open && '-rotate-90',
              )}
            />
            <span
              className={cn(
                'ml-auto rounded-full px-2 py-0.5 text-xs font-medium tabular-nums',
                running > 0
                  ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400'
                  : 'bg-muted text-muted-foreground',
              )}
            >
              {running > 0
                ? t('agents.subagents.runningCount', { count: running })
                : t('agents.subagents.doneCount', {
                    count: subagents.length,
                  })}
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
            {list}
          </CollapsibleContent>
        </Collapsible>
      ) : (
        list
      )}
    </div>
  );
});
