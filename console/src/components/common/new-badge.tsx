import { Badge } from '@/components/ui/badge';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';

/**
 * The one "new" tone shared by every marker in the app (item badges, the menu
 * bar's new-page marker, the "new" lifecycle chip). Primary-tinted rather than
 * red or green: red reads as an error and green is the HTTP status pill's
 * colour. The light text is mixed toward black and the dark text toward white
 * to keep small caps readable on the translucent fill in both themes.
 */
export const NEW_TONE =
  'border-primary/25 bg-primary/10 text-[color:color-mix(in_oklab,var(--primary)_85%,black)] dark:text-[color:color-mix(in_oklab,var(--primary)_80%,white)]';

const SIZES = {
  sm: 'h-4 gap-1 px-1.5 text-[10px]',
  md: 'h-5 gap-1.5 px-2 text-[11px]',
} as const;

export interface NewBadgeProps {
  /** The whole item is new: reads "New". */
  isNew?: boolean;
  /** Only part of an aggregate is new (a port's services): reads "+N new". Ignored when `isNew`. */
  count?: number;
  /** Explains what "new" means here; shown on hover and read after the label. */
  title?: string;
  className?: string;
  size?: keyof typeof SIZES;
}

/**
 * Marks an item as new. Renders nothing unless `isNew` is set or `count` is
 * above zero, so a cell can always include it. It never shrinks or wraps, and
 * centres itself on the cross axis: truncate the text beside it, not the badge.
 */
export function NewBadge({
  isNew,
  count,
  title,
  className,
  size = 'sm',
}: NewBadgeProps) {
  const t = useT();
  const partial = !isNew && count !== undefined && count > 0;
  if (!isNew && !partial) return null;

  const label = partial
    ? t('components.newBadge.count', { count })
    : t('components.newBadge');

  return (
    <Badge
      variant="outline"
      role="img"
      // The label is the name; the title is the description (a screen reader reads it after the name, once).
      aria-label={label}
      title={title}
      data-slot="new-badge"
      className={cn(
        'shrink-0 self-center whitespace-nowrap rounded-full py-0 font-semibold uppercase leading-none tracking-wide',
        NEW_TONE,
        SIZES[size],
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="size-1 shrink-0 rounded-full bg-current opacity-80"
      />
      {/* Trim the line box to the caps so flex centring centres the letters
          themselves (an all-caps label has no descenders, so the untrimmed
          box sits it high), and drop the tracking the last letter adds on its
          right. */}
      <span className="-mr-[0.05em] [text-box:trim-both_cap_alphabetic]">
        {label}
      </span>
    </Badge>
  );
}
