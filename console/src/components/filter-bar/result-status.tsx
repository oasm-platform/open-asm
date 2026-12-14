import { useT } from '@/lib/i18n-dictionary';
import { SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { EmptyState } from '@/components/common/states/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { FilterState } from './use-filter-state';

/**
 * Screen-reader announcement of the result count ("12 results"), updated politely as filters change.
 * Render it once next to the table; pass `count` as undefined while loading to stay silent.
 */
export function ResultStatus({ count }: { count: number | undefined }) {
  const t = useT();
  return (
    <div role="status" aria-live="polite" aria-atomic className="sr-only">
      {count === undefined ? '' : t('components.filterBar.results', { count })}
    </div>
  );
}

/** One removable chip per term of the query (default terms are marked), plus the advanced filter. */
export function ActiveFilterChips({ state, className }: { state: FilterState; className?: string }) {
  const t = useT();
  const listRef = useRef<HTMLUListElement>(null);
  /** The remove button that was pressed (its position in the list) and the query it acted on, until that has rendered. */
  const pressed = useRef<{ index: number; signature: string } | null>(null);
  const signature = `${state.q}\u0000${state.advanced !== undefined}`;

  // A removed chip takes the focus with it. Once the change has rendered, hand it to the chip that took its place
  // (the next one, or the previous one when the last went), else to the filter input. Only when the focus was lost:
  // a user who has moved on (typing in the input) keeps it.
  useEffect(() => {
    const press = pressed.current;
    if (!press || press.signature === signature) return;
    pressed.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const buttons = listRef.current?.querySelectorAll('button');
    if (buttons && buttons.length > 0) buttons[Math.min(press.index, buttons.length - 1)].focus();
    else state.inputRef?.current?.focus();
  }, [signature, state.inputRef]);

  if (state.chips.length === 0 && !state.advanced) return null;
  const press = (index: number, act: () => void) => () => {
    pressed.current = { index, signature };
    act();
  };
  return (
    <ul ref={listRef} aria-label={t('components.filterBar.active')} className={cn('flex flex-wrap items-center justify-center gap-1.5', className)}>
      {state.chips.map((chip, index) => (
        <li key={chip.id}>
          <Badge variant={chip.isDefault ? 'outline' : 'soft'} className="h-7 gap-1 pr-1" title={chip.isDefault ? t('components.filterBar.defaultChip') : undefined}>
            <span className="font-mono text-xs">{chip.label}</span>
            {/* The title above is a mouse hint only; this is what a screen reader gets. */}
            {chip.isDefault && <span className="sr-only">{t('components.filterBar.defaultChip')}</span>}
            <Button type="button" variant="ghost" size="icon-xs" aria-label={t('components.filterBar.removeChip', { filter: chip.label })} onClick={press(index, chip.remove)}>
              <X className="size-3" />
            </Button>
          </Badge>
        </li>
      ))}
      {state.advanced && (
        <li>
          <Badge variant="soft" className="h-7 gap-1 pr-1">
            <SlidersHorizontal aria-hidden />
            {t('components.filterBar.advancedActive')}
            <Button type="button" variant="ghost" size="icon-xs" aria-label={t('components.filterBar.advancedClear')} onClick={press(state.chips.length, state.clearAdvanced)}>
              <X className="size-3" />
            </Button>
          </Badge>
        </li>
      )}
    </ul>
  );
}

/**
 * Empty result of a filtered list: names the active filters as removable chips and offers "Clear filters".
 * Use it instead of a plain "no data" when `state.hasFilters`.
 */
export function FilterEmptyState({ state, title, description, className }: { state: FilterState; title?: string; description?: string; className?: string }) {
  const t = useT();
  return (
    <EmptyState
      className={className}
      title={title ?? t('components.filterBar.empty.title')}
      description={description ?? t('components.filterBar.empty.description')}
      action={
        state.hasFilters ? (
          <Button type="button" variant="outline" size="sm" onClick={state.clear}>
            {t('components.filter.clear')}
          </Button>
        ) : undefined
      }
      secondaryAction={<ActiveFilterChips state={state} />}
    />
  );
}
