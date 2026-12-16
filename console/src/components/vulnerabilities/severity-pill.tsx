import { cn } from '@/lib/utils';
import { SEVERITIES } from './severity-scale';

/** The finding's entry in the shared severity scale; unknown values read as info. */
export const severityOf = (severity?: string | null) => {
  const key = (severity ?? 'info').toLowerCase();
  return SEVERITIES.find((s) => s.key === key) ?? SEVERITIES[SEVERITIES.length - 1];
};

/** The severity of a vulnerability, drawn the same in lists and on its page. */
export function SeverityPill({ severity }: { severity?: string | null }) {
  const s = severityOf(severity);
  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-md bg-muted/60 px-2 text-xs font-semibold uppercase tracking-wide ring-1 ring-inset ring-border',
        s.text,
      )}
    >
      <span className={cn('size-1.5 rounded-full', s.bar)} />
      {s.label}
    </span>
  );
}
