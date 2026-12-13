import { useT } from '@/lib/i18n-dictionary';
import { useId, useState } from 'react';
import { Group, Plus, Trash2, Ungroup } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import {
  FILTER_LIMITS, addCondition, conditionError, countConditions, filterError, groupWithPrevious, isGroup, isNullaryOp, opLabel,
  removeCondition, stripIds, toggleLogic, ungroup, updateCondition, withIds, type Filter, type FilterCondition,
  type FilterFieldConfig, type FilterLogic, type Path,
} from './filter-model';
import { ValueInput } from './value-input';

interface Props {
  fields: FilterFieldConfig[];
  value: Filter | undefined;
  onApply: (f: Filter | undefined) => void;
  onCancel: () => void;
  /** AND-only, no groups, each field at most once — for APIs that take one query param per field. */
  flat?: boolean;
  /**
   * Extra check of the whole draft (a cap the field list cannot know, e.g. the page's own conditions). Its message shows
   * inline and keeps Apply disabled while it is set. Gets the draft without the builder's client-side ids.
   */
  validate?: (draft: Filter) => string | null;
  /** Text of the button that applies an empty filter. Say what it clears when that is not everything. */
  clearLabel?: string;
  className?: string;
}

export function FilterBuilder({ fields, value, onApply, onCancel, flat = false, validate, clearLabel, className }: Props) {
  const t = useT();
  const errorId = useId();
  // Every condition and group carries a stable id (the React key of its row), so a row's local state follows the row
  // when another one is removed or grouped; ids never leave the builder (see trimmed()).
  const [draft, setDraftState] = useState<Filter>(() =>
    withIds(value?.items.length ? value : addCondition({ logic: 'and', items: [] }, fields)),
  );
  const setDraft = (next: Filter) => setDraftState(withIds(next));
  const tooMany = countConditions(draft) > FILTER_LIMITS.conditions;
  // Row errors show under their value; these two have no row, so they show above the actions.
  const formError = tooMany ? t('components.filter.error.maxConditions', { max: FILTER_LIMITS.conditions }) : (validate?.(stripIds(draft)) ?? null);
  const error = filterError(draft, fields) ?? formError;
  const usedFields = new Set(draft.items.flatMap((i) => (isGroup(i) ? [] : [i.field])));
  const addable = flat ? fields.filter((f) => !usedFields.has(f.key)) : fields;
  const trimmed = (): Filter => {
    const trim = (c: FilterCondition): FilterCondition => ({ ...c, value: Array.isArray(c.value) ? c.value.map((s) => s.trim()) : c.value.trim() });
    return stripIds({ ...draft, items: draft.items.map((i) => (isGroup(i) ? { ...i, conditions: i.conditions.map(trim) } : trim(i))) });
  };

  // Render helpers, not components: a component declared here would remount every render and drop input focus.
  const renderLogic = (logic: FilterLogic, groupIndex?: number) => (
    <Button type="button" variant="outline" size="sm" className="h-6 w-fit px-2 text-xs"
      aria-label={t('components.filter.toggleLogic', { logic: logic.toUpperCase() })} onClick={() => setDraft(toggleLogic(draft, groupIndex))}>
      {logic.toUpperCase()}
    </Button>
  );

  const renderRow = (c: FilterCondition, path: Path, extra: React.ReactNode) => {
    const field = fields.find((f) => f.key === c.field) ?? fields[0];
    const update = (patch: Partial<FilterCondition>) => setDraft(updateCondition(draft, path, patch, fields));
    // Below md each condition is a card: [field][operator][actions] over a full-width value.
    // From md up the inner wrapper is display:contents and order-1 moves the actions after the value,
    // giving the single desktop row field / operator / value / actions.
    return (
      // Dark mode: the mobile card takes the card fill, as plain outlines are off there
      <div className="flex flex-col gap-2 rounded-md border p-2 dark:bg-card-surface md:flex-row md:items-start md:rounded-none md:border-0 md:p-0 md:dark:bg-transparent">
        <div className="flex min-w-0 items-start gap-2 md:contents">
          <Select value={c.field} onValueChange={(v) => update({ field: v })}>
            <SelectTrigger aria-label={t('components.filter.field')} className="h-9 w-full min-w-0 flex-1 md:w-36 md:flex-none"><SelectValue /></SelectTrigger>
            <SelectContent>
              {fields.map((f) => (
                <SelectItem key={f.key} value={f.key} disabled={flat && f.key !== c.field && usedFields.has(f.key)}>{f.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={c.op} onValueChange={(v) => update({ op: v as FilterCondition['op'] })}>
            <SelectTrigger aria-label={t('components.filter.operator')} className="h-9 w-full min-w-0 flex-1 md:w-36 md:flex-none"><SelectValue /></SelectTrigger>
            <SelectContent>{field.operators.map((op) => <SelectItem key={op} value={op}>{opLabel(op)}</SelectItem>)}</SelectContent>
          </Select>
          <div className="flex shrink-0 md:order-1">
            {extra}
            <Button type="button" variant="ghost" size="icon" aria-label={t('components.filter.remove')}
              onClick={() => setDraft(removeCondition(draft, path))}>
              <Trash2 className="size-4" />
            </Button>
          </div>
        </div>
        {/* has: / no: take no operand */}
        {!isNullaryOp(c.op) && (
          <ValueInput key={`${c.field}:${c.op}`} field={field} condition={c} error={conditionError(c, fields)}
            onChange={(v) => update({ value: v })} />
        )}
      </div>
    );
  };

  return (
    <form
      className={cn('flex min-h-0 flex-col gap-2', className)}
      onSubmit={(e) => {
        e.preventDefault();
        const clean = trimmed();
        if (!filterError(clean, fields) && !validate?.(clean)) onApply(clean);
      }}
    >
      {/* Conditions scroll; the action bar stays put. px-1 keeps focus rings from being clipped. */}
      <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-1 py-0.5">
        {draft.items.map((item, i) => (
          <div key={item.id ?? i} className="flex flex-col gap-2">
            {i > 0 && (flat ? <span className="px-2 text-xs text-muted-foreground">AND</span> : renderLogic(draft.logic))}
            {isGroup(item) ? (
              <div
                role="group"
                aria-label={t('components.filter.group', { index: draft.items.slice(0, i + 1).filter(isGroup).length })}
                className="flex flex-col gap-2 border-l-2 border-primary pl-2"
              >
                {item.conditions.map((c, j) => (
                  <div key={c.id ?? j} className="flex flex-col gap-2">
                    {j > 0 && renderLogic(item.logic, i)}
                    {renderRow(c, [i, j],
                      <Button type="button" variant="ghost" size="icon" aria-label={t('components.filter.ungroup')}
                        onClick={() => setDraft(ungroup(draft, i, j))}><Ungroup className="size-4" /></Button>,
                    )}
                  </div>
                ))}
              </div>
            ) : (
              renderRow(item, [i], !flat &&
                <Button type="button" variant="ghost" size="icon" aria-label={t('components.filter.groupWithAbove')}
                  disabled={i === 0} onClick={() => setDraft(groupWithPrevious(draft, i))}><Group className="size-4" /></Button>,
              )
            )}
          </div>
        ))}
      </div>
      {formError && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {formError}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
        <Button type="button" variant="ghost" size="sm" disabled={addable.length === 0}
          onClick={() => setDraft(addCondition(draft, addable))}>
          <Plus className="size-4" /> {t('components.filter.add')}
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => onApply(undefined)}>{clearLabel ?? t('components.filter.clearAll')}</Button>
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={!!error} aria-describedby={formError ? errorId : undefined}>{t('components.filter.apply')}</Button>
        </div>
      </div>
    </form>
  );
}
