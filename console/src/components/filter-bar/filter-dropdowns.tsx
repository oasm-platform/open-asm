import { useT } from '@/lib/i18n-dictionary';
import { Ban, Check, ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import useDebounce from '@/hooks/use-debounce';
import { cn } from '@/lib/utils';
import { findFieldByQualifier, staticSuggestions, type FieldConfig } from './field-registry';
import { useReportFilterInteraction } from './filter-interaction';
import { RemoteSuggestions } from './remote-suggestions';
import type { FieldSuggestionsHook, SuggestionOption } from './types';
import type { FilterState } from './use-filter-state';

export type QuickFilter =
  | {
      kind: 'multi';
      /** Qualifier of the field, as in the registry. */
      qualifier: string;
      /** Already translated button text. */
      label: string;
      /** Fixed options. Without them the field's enum values (or remote suggestions) are used. */
      options?: readonly SuggestionOption[];
    }
  | {
      kind: 'date';
      qualifier: string;
      label: string;
    };

interface DropdownsProps {
  fields: readonly FieldConfig[];
  state: FilterState;
  quickFilters: readonly QuickFilter[];
  suggestionsFor?: FieldSuggestionsHook;
  className?: string;
}

/** Quick filter chips: each edits one qualifier of the query and applies at once. Declared per page. */
export function FilterDropdowns({ fields, state, quickFilters, suggestionsFor, className }: DropdownsProps) {
  const t = useT();
  return (
    <div role="group" aria-label={t('components.filter.title')} className={cn('flex flex-wrap items-center gap-2', className)}>
      {quickFilters.map((filter) =>
        filter.kind === 'multi' ? (
          <MultiSelectFilter key={filter.qualifier} filter={filter} field={findFieldByQualifier(fields, filter.qualifier)} state={state} suggestionsFor={suggestionsFor} />
        ) : (
          <DateFilter key={filter.qualifier} filter={filter} state={state} />
        ),
      )}
    </div>
  );
}

interface ChipProps {
  label: string;
  active: boolean;
  /** Included values. */
  count?: number;
  /** Excluded values (negated terms), counted apart from the included ones. */
  excludedCount?: number;
  /** What the chip shows next to its label (a date range). */
  text?: string;
  /** What the chip filters by, in words: it joins the accessible name, so a screen reader hears the value too. */
  summary?: string;
}

function ChipButton({ label, active, count, excludedCount, text, summary, ...rest }: ChipProps & React.ComponentProps<typeof Button>) {
  const t = useT();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn('h-8 gap-1.5', active && 'border-primary/50 bg-primary/5')}
      aria-label={summary ? t('components.filterBar.quick.labelWithValue', { label, value: summary }) : t('components.filterBar.quick.label', { label })}
      {...rest}
    >
      {label}
      {text && <span className="max-w-40 truncate font-mono text-xs text-primary">{text}</span>}
      {count !== undefined && count > 0 && <Badge className="rounded-full px-1.5">{count}</Badge>}
      {excludedCount !== undefined && excludedCount > 0 && (
        <Badge variant="outline" className="rounded-full px-1.5">
          <span aria-hidden>≠</span>
          {excludedCount}
        </Badge>
      )}
      <ChevronDown className="size-3.5 text-muted-foreground" />
    </Button>
  );
}

const sameValue = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The first option of each value: values are React keys and cmdk item values, and fixed and fetched lists can overlap. */
const uniqueByValue = (options: readonly SuggestionOption[]): SuggestionOption[] => {
  const seen = new Set<string>();
  return options.filter((o) => !seen.has(o.value) && seen.add(o.value));
};

interface MultiProps {
  filter: Extract<QuickFilter, { kind: 'multi' }>;
  field: FieldConfig | undefined;
  state: FilterState;
  suggestionsFor?: FieldSuggestionsHook;
}

function MultiSelectFilter({ filter, field, state, suggestionsFor }: MultiProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const remoteSearch = useDebounce(search, 250);
  useReportFilterInteraction(open);
  const selected = state.valuesOf(filter.qualifier);
  // A negated term (`-status:closed`) is a choice of the user too: the chip stays active and the value shows as excluded.
  const excluded = state.valuesOf(filter.qualifier, { negate: true });
  const summary = [...selected, ...excluded.map((value) => t('components.filterBar.quick.notValue', { value }))].join(', ');
  const remote = !filter.options && field?.suggest?.kind === 'remote' && suggestionsFor ? field : undefined;
  const fixed: readonly SuggestionOption[] = filter.options ?? (field && !remote ? staticSuggestions(field) : []);

  const body = (fetched: readonly SuggestionOption[], isFetching: boolean) => {
    const options = uniqueByValue([...fixed, ...fetched]);
    // A value typed into the query that the list does not know stays visible so it can be unchecked.
    const extra = [...selected, ...excluded].filter((v) => !options.some((o) => sameValue(o.value, v))).map((value): SuggestionOption => ({ value }));
    const all = uniqueByValue([...extra, ...options]);
    return (
      <Command shouldFilter={!remote} vimBindings={false}>
        <CommandInput placeholder={t('components.filterBar.quick.search')} value={search} onValueChange={setSearch} />
        <CommandList>
          <CommandEmpty>{isFetching ? t('components.filter.loading') : t('components.filterBar.quick.none')}</CommandEmpty>
          <CommandGroup>
            {all.map((option) => {
              const checked = selected.some((v) => sameValue(v, option.value));
              const negated = !checked && excluded.some((v) => sameValue(v, option.value));
              const text = option.label ?? option.value;
              return (
                // Picking an excluded value includes it: the toggle takes it out of the negated term.
                <CommandItem key={option.value} value={option.value} keywords={[text]} onSelect={() => state.toggleValue(filter.qualifier, option.value)}>
                  {negated ? <Ban className="size-4 text-destructive" aria-hidden /> : <Check className={cn('size-4', checked ? 'opacity-100' : 'opacity-0')} aria-hidden />}
                  <span className={cn('min-w-0 flex-1 truncate', negated && 'text-muted-foreground line-through')}>{text}</span>
                  {negated && <span className="sr-only">{t('components.filterBar.quick.excluded')}</span>}
                  {option.count !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{option.count}</span>}
                </CommandItem>
              );
            })}
          </CommandGroup>
          {selected.length + excluded.length > 0 && (
            <>
              {/* Mounted whatever the search says: clearing the filter must not depend on what is typed in the list. */}
              <CommandSeparator alwaysRender />
              <CommandGroup forceMount>
                <CommandItem forceMount value="__clear__" onSelect={() => state.clearQualifier(filter.qualifier)}>
                  {t('components.filterBar.quick.clear')}
                </CommandItem>
              </CommandGroup>
            </>
          )}
        </CommandList>
      </Command>
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch('');
      }}
    >
      <PopoverTrigger asChild>
        <ChipButton label={filter.label} active={selected.length + excluded.length > 0} count={selected.length} excludedCount={excluded.length} summary={summary} />
      </PopoverTrigger>
      <PopoverContent align="start" className="z-20 w-64 p-0">
        {remote && suggestionsFor ? (
          <RemoteSuggestions key={remote.key} field={remote} search={remoteSearch} enabled={open} suggestionsFor={suggestionsFor}>
            {({ options, isFetching }) => body(options, isFetching)}
          </RemoteSuggestions>
        ) : (
          body([], false)
        )}
      </PopoverContent>
    </Popover>
  );
}

const DAY_RANGE = /^(\d{4}-\d{2}-\d{2}|\*)\.\.(\d{4}-\d{2}-\d{2}|\*)$/;
const SINGLE_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The day inputs' text for a qualifier value: a typed `from..to` range of days ('*' stays empty) or a single day (both inputs). */
function dayRangeOf(raw: string | undefined): { from: string; to: string } {
  if (raw !== undefined && SINGLE_DAY.test(raw)) return { from: raw, to: raw };
  const typed = raw !== undefined ? DAY_RANGE.exec(raw) : null;
  return { from: typed && typed[1] !== '*' ? typed[1] : '', to: typed && typed[2] !== '*' ? typed[2] : '' };
}

function DateFilter({ filter, state }: { filter: Extract<QuickFilter, { kind: 'date' }>; state: FilterState }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  useReportFilterInteraction(open);
  const errorId = useId();
  const raw = state.rawValueOf(filter.qualifier);
  const excludedRaw = state.rawValueOf(filter.qualifier, { negate: true });
  const presets = [
    { label: t('components.filterBar.date.today'), value: '@today' },
    { label: t('components.filterBar.date.last7'), value: '@today-7d..@today' },
    { label: t('components.filterBar.date.last30'), value: '@today-30d..@today' },
    { label: t('components.filterBar.date.last90'), value: '@today-90d..@today' },
  ];
  const activePreset = presets.find((p) => p.value === raw);
  const shownRaw = raw === undefined ? undefined : (activePreset?.label ?? raw);
  const chipText = [shownRaw, excludedRaw === undefined ? undefined : `≠ ${excludedRaw}`].filter((part) => part !== undefined).join(' ');
  const summary = [shownRaw, excludedRaw === undefined ? undefined : t('components.filterBar.quick.notValue', { value: excludedRaw })].filter((part) => part !== undefined).join(', ');
  const [from, setFrom] = useState(() => dayRangeOf(raw).from);
  const [to, setTo] = useState(() => dayRangeOf(raw).to);
  // The query can change under the popover (typing, a preset, Back): the day inputs follow it.
  const [syncedRaw, setSyncedRaw] = useState(raw);
  if (syncedRaw !== raw) {
    setSyncedRaw(raw);
    setFrom(dayRangeOf(raw).from);
    setTo(dayRangeOf(raw).to);
  }
  const invalid = from !== '' && to !== '' && from > to;

  const apply = (value: string | undefined) => {
    state.setQualifier(filter.qualifier, value);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          // Discard whatever was typed into the inputs but never applied.
          setFrom(dayRangeOf(raw).from);
          setTo(dayRangeOf(raw).to);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <ChipButton label={filter.label} active={raw !== undefined || excludedRaw !== undefined} text={chipText === '' ? undefined : chipText} summary={summary === '' ? undefined : summary} />
      </PopoverTrigger>
      <PopoverContent align="start" className="z-20 w-64 p-0">
        <Command vimBindings={false}>
          <CommandList>
            <CommandGroup>
              {presets.map((preset) => (
                <CommandItem key={preset.value} value={preset.label} onSelect={() => apply(preset.value)}>
                  <Check className={cn('size-4', activePreset?.value === preset.value ? 'opacity-100' : 'opacity-0')} aria-hidden />
                  {preset.label}
                </CommandItem>
              ))}
              {(raw !== undefined || excludedRaw !== undefined) && (
                <CommandItem
                  value={t('components.filterBar.quick.clear')}
                  onSelect={() => {
                    state.clearQualifier(filter.qualifier);
                    setOpen(false);
                  }}
                >
                  {t('components.filterBar.quick.clear')}
                </CommandItem>
              )}
            </CommandGroup>
          </CommandList>
        </Command>
        <form
          className="flex flex-col gap-2 border-t p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!invalid && (from !== '' || to !== '')) apply(`${from || '*'}..${to || '*'}`);
          }}
        >
          <p className="text-xs font-medium text-muted-foreground">{t('components.filterBar.date.custom')}</p>
          <label className="flex items-center gap-2 text-xs">
            <span className="w-10 shrink-0">{t('components.filterBar.date.from')}</span>
            <Input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} className="h-8" />
          </label>
          <label className="flex items-center gap-2 text-xs">
            <span className="w-10 shrink-0">{t('components.filterBar.date.to')}</span>
            <Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} className="h-8" />
          </label>
          {invalid && <p id={errorId} role="alert" className="text-xs text-destructive">{t('components.filterBar.date.invalidRange')}</p>}
          <Button type="submit" size="sm" disabled={invalid || (from === '' && to === '')}>
            {t('components.filter.apply')}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}
