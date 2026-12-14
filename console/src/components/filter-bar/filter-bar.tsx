import { useT } from '@/lib/i18n-dictionary';
import { Command as CommandPrimitive } from 'cmdk';
import { ChevronDown, Search, SlidersHorizontal, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import useDebounce from '@/hooks/use-debounce';
import { cn } from '@/lib/utils';
import { AdvancedFilterBadge, AdvancedFilterDialog } from './advanced-filter-dialog';
import { FilterDropdowns, type QuickFilter } from './filter-dropdowns';
import { useReportFilterInteraction } from './filter-interaction';
import type { FieldConfig } from './field-registry';
import { QUERY_LIMITS, normalizeQuery, quoteValue, tokenize, type QueryError, type TokenKind } from './query-language';
import { RemoteSuggestions } from './remote-suggestions';
import {
  applySuggestion,
  completionContext,
  qualifierSuggestions,
  sanitizePastedText,
  staticValueSuggestions,
  type SuggestionItem,
} from './suggestions';
import type { FieldSuggestionsHook, FilterPreset, SuggestionOption } from './types';
import type { FilterState } from './use-filter-state';

const TOKEN_CLASS: Record<TokenKind, string> = {
  space: '',
  text: 'text-foreground',
  negation: 'text-destructive',
  qualifier: 'text-primary',
  colon: 'text-muted-foreground',
  comma: 'text-muted-foreground',
  value: 'text-foreground',
};
const ERROR_CLASS = 'underline decoration-destructive decoration-wavy underline-offset-4';
const GROUP_ORDER: SuggestionItem['group'][] = ['qualifiers', 'values', 'operators', 'dates'];
const REMOTE_SEARCH_DELAY_MS = 250;

/** The query with colours behind a transparent input; error ranges get a wavy underline. */
function QueryHighlight({ q, errors, scrollLeft }: { q: string; errors: readonly QueryError[]; scrollLeft: number }) {
  const tokens = useMemo(() => tokenize(q), [q]);
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center overflow-hidden font-mono text-sm">
      <span className="whitespace-pre" style={{ transform: `translateX(${-scrollLeft}px)` }}>
        {tokens.map((tok) => {
          const bad = errors.some((e) => tok.kind !== 'space' && tok.start < Math.max(e.end, e.start + 1) && e.start < tok.end);
          return (
            <span key={`${tok.start}:${tok.kind}`} className={cn(TOKEN_CLASS[tok.kind], bad && ERROR_CLASS)}>
              {tok.raw}
            </span>
          );
        })}
      </span>
    </div>
  );
}

interface SuggestionListProps {
  items: SuggestionItem[];
  isFetching?: boolean;
  /** Reports how many rows are listed (0 on unmount) to the live region that stays mounted next to the input. */
  onCountChange: (count: number) => void;
  /** False until the user pressed an arrow key: the first row is then only a Tab target, not shown as selected. */
  navigated: boolean;
  onPick: (item: SuggestionItem) => void;
  setListElement: (el: HTMLElement | null) => void;
}

function SuggestionList({ items, isFetching = false, onCountChange, navigated, onPick, setListElement }: SuggestionListProps) {
  const t = useT();
  const count = items.length;
  useEffect(() => {
    onCountChange(count);
    return () => onCountChange(0);
  }, [count, onCountChange]);
  const headings: Record<SuggestionItem['group'], string> = {
    qualifiers: t('components.filterBar.suggestions.qualifiers'),
    values: t('components.filterBar.suggestions.values'),
    operators: t('components.filterBar.suggestions.operators'),
    dates: t('components.filterBar.suggestions.dates'),
  };
  return (
    <CommandList ref={setListElement} className="max-h-72">
      {items.length === 0 && (
        <div className="py-4 text-center text-sm text-muted-foreground">
          {isFetching ? t('components.filter.loading') : t('components.filter.noSuggestions')}
        </div>
      )}
      {GROUP_ORDER.map((group) => {
        const rows = items.filter((item) => item.group === group);
        if (rows.length === 0) return null;
        return (
          <CommandGroup key={group} heading={headings[group]}>
            {rows.map((item) => (
              <CommandItem
                key={item.id}
                value={item.id}
                // Keep the focus (and the caret) in the input: a blur would close the list before the pick lands.
                onMouseDown={(e) => e.preventDefault()}
                onSelect={() => onPick(item)}
                // Fixed columns (label | description | example/count) so every row lines up; the pointer gets its own
                // hover fill because the keyboard highlight stays hidden until the user navigates.
                className={cn(
                  // `!`: the pointer fill must beat the transparent keyboard-highlight override below (same specificity, later in the CSS).
                  'grid grid-cols-[minmax(7rem,11rem)_minmax(0,1fr)_auto] items-baseline gap-x-3 hover:bg-accent! hover:text-accent-foreground!',
                  !navigated && 'data-[selected=true]:bg-transparent data-[selected=true]:text-popover-foreground',
                )}
              >
                <span className="truncate font-mono">{item.label}</span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">{item.description ?? ''}</span>
                {item.example ? (
                  <span className="hidden justify-self-end truncate font-mono text-xs text-muted-foreground sm:inline">{item.example}</span>
                ) : item.count !== undefined ? (
                  <span className="justify-self-end text-xs text-muted-foreground tabular-nums">{item.count}</span>
                ) : (
                  <span />
                )}
              </CommandItem>
            ))}
          </CommandGroup>
        );
      })}
    </CommandList>
  );
}

const remoteItems = (options: readonly SuggestionOption[]): SuggestionItem[] =>
  options.map((o) => ({ id: `values:${o.value}`, label: o.label ?? o.value, insert: quoteValue(o.value), group: 'values', count: o.count }));

/** The first item of each id: ids are React keys and cmdk values, and the static and remote lists can overlap. */
const uniqueById = (items: readonly SuggestionItem[]): SuggestionItem[] => {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.id) && seen.add(item.id));
};

export interface FilterBarProps {
  fields: readonly FieldConfig[];
  state: FilterState;
  /** Hook adapter for fields with `suggest: { kind: 'remote' }` (also feeds the advanced dialog). */
  suggestionsFor?: FieldSuggestionsHook;
  /** Dropdown chips next to the input (Severity, Status, dates...). */
  quickFilters?: readonly QuickFilter[];
  /** Entries of the "Filters" menu. */
  presets?: readonly FilterPreset[];
  /** Page buttons rendered after the input (export, refresh...). */
  actions?: React.ReactNode;
  placeholder?: string;
  /** Show the advanced (AND/OR builder) button. Default true. */
  advanced?: boolean;
  className?: string;
}

export function FilterBar({ fields, state, suggestionsFor, quickFilters, presets, actions, placeholder, advanced = true, className }: FilterBarProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  // The state's ref too (when it has one), so the chips can return the focus to this input.
  const stateInputRef = state.inputRef;
  const setInputElement = useCallback(
    (el: HTMLInputElement | null) => {
      inputRef.current = el;
      if (stateInputRef) stateInputRef.current = el;
    },
    [stateInputRef],
  );
  const wrapperRef = useRef<HTMLDivElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const errorsId = useId();
  const invalidHintId = useId();
  const [open, setOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const [navigated, setNavigated] = useState(false);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [listElement, setListElement] = useState<HTMLElement | null>(null);
  const [activeValue, setActiveValue] = useState('');
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [suggestionCount, setSuggestionCount] = useState(0);
  // Text of an IME composition in progress. The query state only sees it once the composition ends, so the
  // debounced auto-apply cannot commit half-composed characters.
  const [composingText, setComposingText] = useState<string | null>(null);

  const { draft, errors } = state;
  const shownText = composingText ?? draft;
  const ctx = useMemo(() => completionContext(draft, caret, fields), [draft, caret, fields]);
  const staticItems = useMemo(() => {
    if (ctx.kind === 'qualifier') return qualifierSuggestions(ctx.prefix, fields, t);
    if (ctx.kind === 'value') return staticValueSuggestions(ctx, fields, t);
    return [];
  }, [ctx, fields, t]);
  const remoteField = ctx.kind === 'value' && ctx.field?.suggest?.kind === 'remote' && suggestionsFor ? ctx.field : undefined;
  const remoteSearch = useDebounce(ctx.kind === 'value' ? ctx.prefix : '', REMOTE_SEARCH_DELAY_MS);
  const visible = open && ctx.kind !== 'none' && (staticItems.length > 0 || remoteField !== undefined);
  useReportFilterInteraction(visible);

  // Caret placement after a programmatic edit (an accepted suggestion, a paste).
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (input && pendingCaret.current !== null) {
      const at = Math.min(pendingCaret.current, input.value.length);
      input.setSelectionRange(at, at);
      pendingCaret.current = null;
      setCaret(at);
    }
    if (input) setScrollLeft(input.scrollLeft);
  }, [draft]);

  // aria-activedescendant needs the DOM id cmdk gave the highlighted row.
  useEffect(() => {
    setActiveId(visible ? (listElement?.querySelector('[cmdk-item][aria-selected="true"]')?.id ?? undefined) : undefined);
  }, [visible, listElement, activeValue]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The caret can move (arrows, Home/End, a click) and scroll the input without any text change: follow both.
  const syncCaret = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    setCaret(input.selectionStart ?? input.value.length);
    setScrollLeft(input.scrollLeft);
  }, []);

  const submit = () => {
    if (state.commit()) setOpen(false);
  };

  const pick = (item: SuggestionItem) => {
    if (ctx.kind === 'none') return;
    const next = applySuggestion(draft, ctx, item);
    pendingCaret.current = next.caret;
    setNavigated(false);
    if (ctx.kind === 'value' && item.group !== 'operators') {
      // A finished value applies at once; the space (normalising drops it) lets the next term start.
      if (state.commit(next.q)) {
        const settled = normalizeQuery(next.q, fields) + ' ';
        state.setDraft(settled);
        pendingCaret.current = settled.length;
      }
    } else {
      state.setDraft(next.q);
    }
    inputRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // keyCode 229 is how Safari reports the Enter that ends a composition (isComposing is already false then).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    switch (e.key) {
      case 'Home':
      case 'End':
        // cmdk would turn them into "first / last row" and cancel them; the input needs them to move the caret.
        e.stopPropagation();
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        if (!open) {
          e.preventDefault(); // opening, not moving
          setOpen(true);
        } else if (!navigated) {
          // The first arrow press lands on the first (or last) row; cmdk moves from there.
          e.preventDefault();
          const rows = listElement?.querySelectorAll('[cmdk-item]');
          const target = rows && rows.length > 0 ? rows[e.key === 'ArrowDown' ? 0 : rows.length - 1] : undefined;
          if (target) {
            setActiveValue(target.getAttribute('data-value') ?? '');
            setNavigated(true);
          }
        }
        break;
      case 'Enter':
        // With a highlighted row cmdk picks it; otherwise Enter applies the query.
        if (!(visible && navigated)) {
          e.preventDefault();
          submit();
        }
        break;
      case 'Tab': {
        // The highlighted row, else the first one: Tab accepts the top suggestion like in GitHub's search.
        const row =
          visible && !e.shiftKey
            ? (listElement?.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]') ?? listElement?.querySelector<HTMLElement>('[cmdk-item]:not([aria-disabled="true"])'))
            : null;
        if (row) {
          e.preventDefault();
          row.click();
        }
        break;
      }
      case 'Escape':
        if (visible) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
        }
        break;
    }
  };

  const onPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const raw = e.clipboardData.getData('text');
    const clean = sanitizePastedText(raw);
    if (clean === raw) return; // nothing to fix: the browser pastes (and maxLength trims) natively
    e.preventDefault();
    const input = e.currentTarget;
    const from = input.selectionStart ?? draft.length;
    const to = input.selectionEnd ?? from;
    const next = (draft.slice(0, from) + clean + draft.slice(to)).slice(0, QUERY_LIMITS.input);
    pendingCaret.current = Math.min(from + clean.length, next.length);
    state.setDraft(next);
  };

  const hasErrors = errors.length > 0;
  const showClear = draft !== '' || !state.isDefault;
  const clearQuery = () => {
    if (state.isDefault) state.clear();
    else state.reset();
    inputRef.current?.focus();
  };
  const focusError = (error: QueryError) => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(error.start, Math.max(error.start, error.end));
  };
  const shownErrors = errors.slice(0, 3);

  const input = (
    <div
      ref={wrapperRef}
      className={cn(
        'order-first flex h-9 w-full min-w-0 basis-full items-center gap-2 rounded-md border border-input bg-transparent px-2 transition-[color,box-shadow] sm:order-none sm:basis-0 sm:flex-1 dark:bg-input/30',
        'focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50',
        hasErrors && 'border-destructive focus-within:border-destructive focus-within:ring-destructive/20',
      )}
    >
      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="relative h-full min-w-0 flex-1">
        <QueryHighlight q={shownText} errors={errors} scrollLeft={scrollLeft} />
        <input
          ref={setInputElement}
          type="text"
          role="combobox"
          aria-label={t('components.filterBar.label')}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={visible}
          aria-controls={visible ? listElement?.id : undefined}
          aria-activedescendant={visible && navigated ? activeId : undefined}
          aria-invalid={hasErrors || undefined}
          aria-describedby={hasErrors ? errorsId : undefined}
          aria-keyshortcuts="Control+/ Meta+/"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={QUERY_LIMITS.input}
          placeholder={placeholder ?? t('components.filterBar.placeholder')}
          value={shownText}
          // The text is painted by QueryHighlight; the input only supplies the caret and selection.
          className="absolute inset-0 h-full w-full bg-transparent font-mono text-sm text-transparent caret-foreground outline-none selection:bg-primary/25 placeholder:font-sans placeholder:text-muted-foreground"
          onChange={(e) => {
            if (composingText !== null || (e.nativeEvent as InputEvent).isComposing) {
              setComposingText(e.target.value);
              return;
            }
            state.setDraft(e.target.value);
            setOpen(true);
            setNavigated(false);
            setActiveValue('');
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onCompositionStart={(e) => setComposingText(e.currentTarget.value)}
          onCompositionEnd={(e) => {
            setComposingText(null);
            state.setDraft(e.currentTarget.value);
            setOpen(true);
            setNavigated(false);
            setActiveValue('');
            setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          }}
          onSelect={syncCaret}
          onKeyUp={syncCaret}
          onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}
          onFocus={() => {
            setOpen(true);
            syncCaret();
          }}
          onClick={() => {
            setOpen(true);
            syncCaret();
          }}
          onBlur={(e) => {
            setOpen(false);
            // A composition that never delivered its end event (blur cancels it in some browsers) must not stay local.
            if (composingText !== null) {
              setComposingText(null);
              state.setDraft(e.currentTarget.value);
            }
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
      </div>
      {showClear && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label={state.isDefault ? t('components.filterBar.clear') : t('components.filterBar.reset')}
          title={state.isDefault ? t('components.filterBar.clear') : t('components.filterBar.reset')}
          onClick={clearQuery}
        >
          <X className="size-4" />
        </Button>
      )}
    </div>
  );

  const list = (items: SuggestionItem[], isFetching?: boolean) => (
    <SuggestionList items={uniqueById(items)} isFetching={isFetching} onCountChange={setSuggestionCount} navigated={navigated} onPick={pick} setListElement={setListElement} />
  );

  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        {presets && presets.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" className="h-9 shrink-0">
                {t('components.filterBar.presets')}
                <ChevronDown className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
              {presets.map((preset) => (
                <DropdownMenuItem key={preset.label} className="flex-col items-start gap-0.5" onSelect={() => state.commit(preset.q)}>
                  <span>{preset.label}</span>
                  <span className="max-w-full truncate font-mono text-xs text-muted-foreground">{preset.description ?? preset.q}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              {!state.isDefault && <DropdownMenuItem onSelect={() => state.reset()}>{t('components.filterBar.reset')}</DropdownMenuItem>}
              <DropdownMenuItem disabled={!state.hasFilters} onSelect={() => state.clear()}>
                {t('components.filter.clear')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <CommandPrimitive
          shouldFilter={false}
          // The input lives inside the root: its Ctrl+N/J/P/K "vim" shortcuts would swallow keys like Ctrl+K.
          vimBindings={false}
          loop
          label={t('components.filterBar.label')}
          value={activeValue}
          onValueChange={setActiveValue}
          className="contents"
        >
          <Popover
            open={visible}
            onOpenChange={(next) => {
              if (!next) setOpen(false);
            }}
          >
            <PopoverAnchor asChild>{input}</PopoverAnchor>
            <PopoverContent
              align="start"
              className="z-20 w-[min(40rem,calc(100vw-2rem))] p-0"
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              // Clicks in the input are not "outside"; a mousedown anywhere in the list must not blur the input.
              onInteractOutside={(e) => {
                if (wrapperRef.current?.contains(e.target as Node)) e.preventDefault();
              }}
              onMouseDown={(e) => e.preventDefault()}
            >
              {remoteField && suggestionsFor ? (
                <RemoteSuggestions key={remoteField.key} field={remoteField} search={remoteSearch} enabled={visible} suggestionsFor={suggestionsFor}>
                  {({ options, isFetching }) => list([...staticItems, ...remoteItems(options)], isFetching)}
                </RemoteSuggestions>
              ) : (
                list(staticItems)
              )}
            </PopoverContent>
          </Popover>
          <span role="status" aria-live="polite" className="sr-only">
            {visible && suggestionCount > 0 ? t('components.filterBar.suggestionCount', { count: suggestionCount }) : ''}
          </span>
        </CommandPrimitive>

        {advanced && (
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="relative size-9 shrink-0"
            aria-label={t('components.filterBar.advanced')}
            // An unparsable committed query cannot be edited as a tree: applying would drop its terms.
            disabled={state.invalid}
            aria-describedby={state.invalid ? invalidHintId : undefined}
            title={state.invalid ? t('components.filterBar.errors.title') : t('components.filterBar.advanced')}
            onClick={() => setAdvancedOpen(true)}
          >
            <SlidersHorizontal className="size-4" />
            {state.advanced && <Badge className="absolute -top-1 -right-1 size-2 rounded-full p-0" aria-hidden />}
          </Button>
        )}
        {/* `title` alone does not reach a keyboard or screen-reader user: say why the button is off in text. */}
        {advanced && state.invalid && (
          <span id={invalidHintId} className="sr-only">
            {t('components.filterBar.errors.title')}
          </span>
        )}
        {actions}
      </div>

      {quickFilters && quickFilters.length > 0 && (
        <FilterDropdowns fields={fields} state={state} quickFilters={quickFilters} suggestionsFor={suggestionsFor} />
      )}

      {advanced && state.advanced && <AdvancedFilterBadge fields={fields} state={state} onEdit={() => setAdvancedOpen(true)} />}

      {hasErrors && (
        <div id={errorsId} aria-live="polite" className="flex flex-col gap-0.5 text-xs text-destructive">
          <p className="font-medium">{t('components.filterBar.errors.title')}</p>
          <ul className="flex flex-col gap-0.5">
            {shownErrors.map((error, i) => (
              <li key={`${error.start}:${error.code}:${i}`}>
                <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => focusError(error)}>
                  {error.message}
                </button>
              </li>
            ))}
          </ul>
          {errors.length > shownErrors.length && <p>{t('components.filterBar.errors.more', { count: errors.length - shownErrors.length })}</p>}
        </div>
      )}

      {advanced && <AdvancedFilterDialog open={advancedOpen} onOpenChange={setAdvancedOpen} fields={fields} state={state} suggestionsFor={suggestionsFor} />}
    </div>
  );
}
