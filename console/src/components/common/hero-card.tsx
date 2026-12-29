import { cn } from '@/lib/utils';
import { Children, type ReactNode } from 'react';

/**
 * Top of a detail page (finding, issue): a colored bar, the badges and facts
 * that say what it is, and a strip of `HeroMetric`s, three or four, below.
 */
export function HeroCard({
  accent,
  children,
  metrics,
  testId,
}: {
  /** Background class of the bar */
  accent: string;
  children: ReactNode;
  metrics: ReactNode;
  testId?: string;
}) {
  return (
    <section
      className="overflow-hidden rounded-xl border bg-card"
      data-testid={testId}
    >
      <div className="flex">
        {/* Inset and rounded: a full-height bar would be cut by the card's corners. */}
        <div
          className={cn('my-5 ml-5 w-1 shrink-0 rounded-full', accent)}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col gap-4 p-5 pl-4">
          {children}
        </div>
      </div>
      <div
        className={cn(
          'grid grid-cols-2 border-t bg-muted/30 [&>*]:border-border max-md:[&>*:nth-child(odd):last-child]:col-span-2 max-md:[&>*:nth-child(odd):not(:last-child)]:border-r max-md:[&>*:nth-child(n+3)]:border-t md:[&>*:not(:first-child)]:border-l',
          Children.toArray(metrics).length === 3
            ? 'md:grid-cols-3'
            : 'md:grid-cols-4',
        )}
      >
        {metrics}
      </div>
    </section>
  );
}

/** One value of the strip: its name, the value, and a remark under it. */
export function HeroMetric({
  label,
  children,
  sub,
  testId,
}: {
  label: ReactNode;
  children: ReactNode;
  sub?: ReactNode;
  testId?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-5 py-4" data-testid={testId}>
      <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <div className="flex min-h-7 min-w-0 items-center gap-1.5 text-lg font-semibold tabular-nums">
        {children}
      </div>
      {sub && (
        <div className="min-w-0 text-xs text-muted-foreground">{sub}</div>
      )}
    </div>
  );
}
