import { useT, type TFunction } from '@/lib/i18n-dictionary';
import { Pencil, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useIsMobile } from '@/hooks/use-mobile';
import { FilterBuilder } from '../filter-builder/filter-builder';
import { FILTER_LIMITS, filterToText, type Filter, type FilterFieldConfig, type FilterOp, type FilterSuggestion } from '../filter-builder/filter-model';
import { staticSuggestions, toBuilderField, type FieldConfig } from './field-registry';
import { combineFilters } from './filter-combine';
import { TOO_MANY_HEAVY_MESSAGE, parseQuery } from './query-language';
import type { FieldSuggestionsHook } from './types';
import { parseNow, type FilterState } from './use-filter-state';

const NULLARY: readonly FilterOp[] = ['exists', 'missing'];

/** The registry as the AND/OR builder's field list: has: / no: become the exists / missing operators. */
export function useBuilderFields(fields: readonly FieldConfig[], suggestionsFor?: FieldSuggestionsHook): FilterFieldConfig[] {
  const t = useT();
  return useMemo(
    () =>
      fields.map((field) => {
        const base = toBuilderField(field, t(field.labelKey), (search, enabled) => {
          if (field.suggest?.kind === 'remote') {
            if (!suggestionsFor) return { options: [] as FilterSuggestion[], isFetching: false };
            const { options, isFetching } = suggestionsFor(field, search, enabled);
            return { options: options.map((o) => ({ value: o.value, label: o.label ?? o.value })), isFetching };
          }
          const needle = search.toLowerCase();
          return { options: staticSuggestions(field).filter((o) => o.value.toLowerCase().includes(needle)), isFetching: false };
        });
        return field.nullable ? { ...base, operators: [...base.operators, ...NULLARY.filter((op) => !base.operators.includes(op))] } : base;
      }),
    [fields, suggestionsFor, t],
  );
}

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fields: readonly FieldConfig[];
  state: FilterState;
  suggestionsFor?: FieldSuggestionsHook;
}

/**
 * Why the request the tree would make is over the server's caps, null when it fits. The builder only checks the tree
 * (count and values); the caps apply to the whole request: the free text and the page's context conditions count too,
 * and while an advanced tree is edited the committed query's conditions are ANDed into it (an OR tree is distributed
 * over them). Without one, applying replaces the query's conditions with the tree, so only the tree counts.
 */
export function treeLimitError(tree: Filter | undefined, state: FilterState, fields: readonly FieldConfig[], t: TFunction): string | null {
  if (!tree || tree.items.length === 0) return null;
  const query =
    state.advanced !== undefined ? parseQuery(state.q, fields, parseNow(state.q), state.parseOptions).filter : undefined;
  const combined = combineFilters(tree, query, fields, state.parseOptions, state.text !== '');
  if (combined.tooHeavy) return TOO_MANY_HEAVY_MESSAGE;
  if (combined.overflow) return t('components.filterBar.advancedTooMany', { max: FILTER_LIMITS.conditions });
  return null;
}

/** The builder and the limit error of the last refused apply. It lives with the builder, so closing the dialog clears it. */
function AdvancedBuilder({ fields, builderFields, state, onClose }: { fields: readonly FieldConfig[]; builderFields: FilterFieldConfig[]; state: FilterState; onClose: () => void }) {
  const t = useT();
  const [limitError, setLimitError] = useState<string | null>(null);
  // While an advanced tree is active, edit that tree itself: `state.filter` is its OR-distributed expansion with the
  // query's terms folded in, which applying would write back as the new advanced tree.
  const editAdvanced = state.advanced !== undefined;
  return (
    <>
      {limitError && (
        <p role="alert" className="text-xs text-destructive">
          {limitError}
        </p>
      )}
      <FilterBuilder
        fields={builderFields}
        value={editAdvanced ? state.advanced : (state.filter ?? state.advanced)}
        // Live: the caps that need the whole request show inline and keep Apply off; the check on apply below stays as a backstop.
        validate={(draft) => treeLimitError(draft, state, fields, t)}
        // With an advanced tree active only that tree is replaced; the query's own terms stay.
        clearLabel={editAdvanced ? t('components.filterBar.advancedClear') : undefined}
        onApply={(tree) => {
          const error = treeLimitError(tree, state, fields, t);
          setLimitError(error);
          if (error) return;
          if (editAdvanced) state.setAdvanced(tree && tree.items.length > 0 ? tree : undefined);
          else state.applyFilterTree(tree);
          onClose();
        }}
        onCancel={onClose}
        className="flex-1"
      />
    </>
  );
}

/**
 * The AND/OR builder over the whole filter. Applying writes the tree into `q` when the query language can say it
 * and otherwise keeps it as the advanced filter (see FilterState.applyFilterTree).
 */
export function AdvancedFilterDialog({ open, onOpenChange, fields, state, suggestionsFor }: DialogProps) {
  const t = useT();
  const isMobile = useIsMobile();
  const builderFields = useBuilderFields(fields, suggestionsFor);
  const builder = <AdvancedBuilder fields={fields} builderFields={builderFields} state={state} onClose={() => onOpenChange(false)} />;
  // An unparsable committed query has no `filter`; a builder opened on it would drop its terms on apply.
  const shown = open && !state.invalid;
  // Closing it for good, not just hiding it: `open` would otherwise still be true and the dialog would pop up again by
  // itself as soon as the query parses again.
  useEffect(() => {
    if (open && state.invalid) onOpenChange(false);
  }, [open, state.invalid, onOpenChange]);

  if (isMobile) {
    return (
      <Sheet open={shown} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" className="max-h-[85dvh] gap-0 rounded-t-xl px-4 pb-4">
          <SheetHeader className="px-0 pt-4 pb-3">
            <SheetTitle>{t('components.filterBar.advanced')}</SheetTitle>
            <SheetDescription>{t('components.filterBar.advancedDescription')}</SheetDescription>
          </SheetHeader>
          {builder}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={shown} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('components.filterBar.advanced')}</DialogTitle>
          <DialogDescription>{t('components.filterBar.advancedDescription')}</DialogDescription>
        </DialogHeader>
        {/* Always rendered inside the content: that unmounts only after the close animation, so the form does not vanish mid-fade. */}
        {builder}
      </DialogContent>
    </Dialog>
  );
}

/** "Advanced filter active" chip with the tree as text, an edit and a remove button. */
export function AdvancedFilterBadge({ fields, state, onEdit }: { fields: readonly FieldConfig[]; state: FilterState; onEdit: () => void }) {
  const t = useT();
  const builderFields = useBuilderFields(fields);
  const hintId = useId();
  if (!state.advanced) return null;
  const summary = filterToText(state.advanced, builderFields);
  return (
    <div className="flex min-w-0 items-center">
      <Badge variant="soft" className="h-7 max-w-full gap-1.5 pr-1">
        <SlidersHorizontal aria-hidden />
        <span className="shrink-0">{t('components.filterBar.advancedActive')}</span>
        <span className="min-w-0 truncate font-mono text-xs" title={summary}>
          {summary}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('components.filterBar.advancedEdit')}
          title={state.invalid ? t('components.filterBar.errors.title') : t('components.filterBar.advancedEdit')}
          aria-describedby={state.invalid ? hintId : undefined}
          disabled={state.invalid}
          onClick={onEdit}
        >
          <Pencil className="size-3" />
        </Button>
        {/* The title is a mouse hint; say why the button is off in text too. */}
        {state.invalid && (
          <span id={hintId} className="sr-only">
            {t('components.filterBar.errors.title')}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('components.filterBar.advancedClear')}
          title={t('components.filterBar.advancedClear')}
          onClick={() => {
            state.clearAdvanced();
            // The badge goes with the tree and takes the focus with it: the filter input is the natural next stop.
            state.inputRef?.current?.focus();
          }}
        >
          <X className="size-3" />
        </Button>
      </Badge>
    </div>
  );
}
