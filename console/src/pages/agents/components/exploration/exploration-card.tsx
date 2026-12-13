import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * One card of the Exploration tab. It always has the three states the tab
 * needs: a skeleton while its data loads, an empty state when there is
 * nothing to show, and its content.
 */
export function ExplorationCard({
  title,
  meta,
  loading = false,
  empty,
  skeletonRows = 2,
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
  children?: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section
      data-testid={testId}
      aria-busy={loading || undefined}
      className={cn('rounded-xl border bg-card/50 p-3', className)}
    >
      <header className="mb-2 flex min-h-5 items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        <h3>{title}</h3>
        {!loading && meta && (
          <span className="normal-case tracking-normal tabular-nums">{meta}</span>
        )}
      </header>
      {loading ? (
        <div className="space-y-2" data-testid="exploration-card-skeleton">
          {Array.from({ length: skeletonRows }, (_, index) => (
            <Skeleton
              key={index}
              className={cn('h-5', index === skeletonRows - 1 ? 'w-2/3' : 'w-full')}
            />
          ))}
        </div>
      ) : empty ? (
        <div className="flex flex-col items-center gap-1.5 px-2 py-4 text-center">
          <empty.icon className="size-4 text-muted-foreground" />
          <p className="text-sm font-medium">{empty.title}</p>
          <p className="text-xs text-muted-foreground">{empty.description}</p>
        </div>
      ) : (
        children
      )}
    </section>
  );
}
