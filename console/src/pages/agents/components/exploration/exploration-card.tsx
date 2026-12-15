import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ChevronDown, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

/**
 * One card of the Exploration tab. It always has the three states the tab
 * needs: a skeleton while its data loads, an empty state when there is
 * nothing to show, and its content. The header folds the card, so a long tab
 * can be cut down to what matters right now.
 */
export function ExplorationCard({
  title,
  meta,
  loading = false,
  empty,
  skeletonRows = 2,
  defaultOpen = true,
  icon: Icon,
  children,
  className,
  testId,
}: {
  title: string;
  /** Right of the title: a count, a status */
  meta?: ReactNode;
  loading?: boolean;
  /** Shown instead of the children when there is nothing to show */
  empty?: { icon: LucideIcon; title: string; description: string } | null;
  skeletonRows?: number;
  /** Starts folded when false */
  defaultOpen?: boolean;
  /** Left of the title */
  icon?: LucideIcon;
  children?: ReactNode;
  className?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <section
        data-testid={testId}
        aria-busy={loading || undefined}
        className={cn('rounded-xl border bg-card/50', className)}
      >
        {/* The heading holds the button, not the other way round: a button
            takes only inline content, and a heading keeps the card findable
            by screen reader heading navigation */}
        <h3 className="m-0">
          <CollapsibleTrigger
            className={cn(
              'flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-[11px] font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground',
            )}
          >
            <ChevronDown
              className={cn(
                'size-3.5 shrink-0 transition-transform duration-200',
                !open && '-rotate-90',
              )}
              aria-hidden
            />
            {Icon && <Icon className="size-3.5 shrink-0" aria-hidden />}
            <span>{title}</span>
            {!loading && meta && (
              <span className="ml-auto normal-case tracking-normal tabular-nums">
                {meta}
              </span>
            )}
          </CollapsibleTrigger>
        </h3>
        <CollapsibleContent className="px-3 pb-3">
          {loading ? (
            <div className="space-y-2" data-testid="exploration-card-skeleton">
              {Array.from({ length: skeletonRows }, (_, index) => (
                <Skeleton
                  key={index}
                  className={cn(
                    'h-5',
                    index === skeletonRows - 1 ? 'w-2/3' : 'w-full',
                  )}
                />
              ))}
            </div>
          ) : empty ? (
            <div className="flex flex-col items-center gap-1.5 px-2 py-4 text-center">
              <empty.icon className="size-4 text-muted-foreground" />
              <p className="text-sm font-medium">{empty.title}</p>
              <p className="text-xs text-muted-foreground">
                {empty.description}
              </p>
            </div>
          ) : (
            children
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
