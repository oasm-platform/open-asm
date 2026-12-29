import { cn } from '@/lib/utils';
import type { ReactNode } from 'react';

/** Right-column card of a detail page: small uppercase title, then rows. */
export function SideCard({
  title,
  action,
  children,
  testId,
  divided = true,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  testId?: string;
  /** False: no rule under the title, and the insets of a `dense` `DetailSection`, so both columns line up. */
  divided?: boolean;
}) {
  return (
    <section
      className={cn(
        'rounded-xl border bg-card',
        !divided && 'flex flex-col gap-2 px-5 py-4',
      )}
      data-testid={testId}
    >
      <header
        className={cn(
          'flex items-center justify-between gap-2',
          divided ? 'min-h-11 border-b px-4 py-2' : 'min-h-7',
        )}
      >
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {title}
        </h3>
        {action}
      </header>
      <div
        className={cn(
          'flex flex-col text-sm',
          divided ? 'gap-3 px-4 py-3' : 'gap-2',
        )}
      >
        {children}
      </div>
    </section>
  );
}

/** A titled block of the main column: icon in a quiet tile, optional action. */
export function DetailSection({
  title,
  icon,
  action,
  children,
  testId,
  dense,
}: {
  title: ReactNode;
  icon: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  testId?: string;
  /** Less space around the section and under its title. */
  dense?: boolean;
}) {
  return (
    <section
      className={cn(
        'flex flex-col px-5',
        dense ? 'gap-2 py-3 first:pt-4 last:pb-4' : 'gap-3 py-5',
      )}
      data-testid={testId}
    >
      <div
        className={cn(
          'flex items-center justify-between gap-2',
          dense ? 'min-h-7 flex-wrap' : 'min-h-8',
        )}
      >
        <h3 className="flex items-center gap-2.5 text-sm font-semibold">
          <span className="flex size-7 items-center justify-center rounded-md bg-muted text-muted-foreground [&>svg]:size-4">
            {icon}
          </span>
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}
