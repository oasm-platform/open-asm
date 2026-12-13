import { useT } from '@/lib/i18n-dictionary';
import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Command, CommandEmpty, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import useDebounce from '@/hooks/use-debounce';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { LIST_OPS, type FilterCondition, type FilterFieldConfig } from './filter-model';

// Render with key={field.key}: useSuggestions is a different hook per field.
export function ValueInput({ field, condition, onChange, error }: {
  field: FilterFieldConfig;
  condition: FilterCondition;
  onChange: (value: string | string[]) => void;
  error: string | null;
}) {
  const t = useT();
  const errorId = useId();
  const isList = LIST_OPS.has(condition.op);
  const values = Array.isArray(condition.value) ? condition.value : [];
  // Scalar ops are fully controlled by the draft; local text is only the list-op chip entry.
  const [listText, setListText] = useState('');
  const text = isList ? listText : (condition.value as string);
  const [open, setOpen] = useState(false);
  // False until an arrow key moved into the list: before that Enter applies the typed text, not the first row.
  const [navigated, setNavigated] = useState(false);
  const [activeValue, setActiveValue] = useState('');
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [listElement, setListElement] = useState<HTMLElement | null>(null);
  const isMobile = useIsMobile();
  const inputRef = useRef<HTMLInputElement>(null);
  const search = useDebounce(text, 300);
  const { options, isFetching } = field.useSuggestions(search, open && condition.op !== 'inSubnet');
  const listVisible = open && options.length > 0;
  // Row errors wait for the user to enter something (a fresh blank row is not an error yet), but a list value that is
  // already a chip must be explained even while the entry box is empty.
  const showError = !!error && (isList ? values.length > 0 || listText !== '' : text !== '');

  // aria-activedescendant needs the DOM id cmdk gave the highlighted row. Found by the row's value rather than by
  // aria-selected, which cmdk only sets a render after the value changed.
  useEffect(() => {
    const row = listVisible && navigated ? Array.from(listElement?.querySelectorAll('[cmdk-item]') ?? []).find((el) => el.getAttribute('data-value') === activeValue) : undefined;
    setActiveId(row?.id || undefined);
  }, [listVisible, navigated, listElement, activeValue]);

  const commit = (v: string) => {
    const next = v.trim();
    if (!next) return;
    setNavigated(false);
    if (isList) {
      if (!values.includes(next)) onChange([...values, next]);
      setListText('');
    } else {
      onChange(next);
      setOpen(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // keyCode 229 is how Safari reports the Enter that ends a composition (isComposing is already false then).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        if (!listVisible) {
          if (options.length > 0) {
            e.preventDefault(); // opening, not moving
            setOpen(true);
          }
        } else if (!navigated) {
          // The first press lands on the first (or last) row; the list (cmdk) moves from there.
          e.preventDefault();
          setActiveValue(options[e.key === 'ArrowDown' ? 0 : options.length - 1].value);
          setNavigated(true);
        }
        break;
      case 'Enter':
        // With a highlighted row the list picks it (cmdk handles the event after this one); otherwise Enter applies the text.
        if (listVisible && navigated) break;
        e.preventDefault();
        {
          const form = e.currentTarget.form;
          if (isList && text.trim()) commit(text);
          else if (isList) form?.requestSubmit();
          else {
            commit(text);
            form?.requestSubmit();
          }
        }
        break;
      case 'Escape':
        if (listVisible) {
          e.preventDefault();
          e.stopPropagation(); // closes the list, not the dialog around it
          setOpen(false);
          setNavigated(false);
        }
        break;
    }
  };

  const input = (
    <Input
      ref={inputRef}
      role="combobox"
      aria-label={t('components.filter.value')}
      aria-autocomplete="list"
      aria-haspopup="listbox"
      aria-expanded={listVisible}
      aria-controls={listVisible ? listElement?.id : undefined}
      aria-activedescendant={activeId}
      aria-invalid={showError || undefined}
      aria-describedby={showError ? errorId : undefined}
      value={text}
      placeholder={condition.op === 'inSubnet' ? '10.0.0.0/8' : isList ? t('components.filter.typeAndEnter') : t('components.filter.value')}
      onFocus={() => setOpen(true)}
      onChange={(e) => {
        setOpen(true);
        setNavigated(false);
        setActiveValue('');
        if (isList) setListText(e.target.value);
        else onChange(e.target.value);
      }}
      // Keep typed-but-unconfirmed list text instead of dropping it on Apply/click-away.
      // Item taps don't blur (onMouseDown below), so closing the inline list on blur is safe.
      onBlur={() => {
        if (isList) commit(listText);
        if (isMobile) setOpen(false);
      }}
      onKeyDown={onKeyDown}
      className="h-9"
    />
  );
  const list = (
    <CommandList ref={setListElement} className={isMobile ? 'max-h-48' : undefined}>
      <CommandEmpty>{isFetching ? t('components.filter.loading') : t('components.filter.noSuggestions')}</CommandEmpty>
      <CommandGroup>
        {options.map((o) => (
          <CommandItem
            key={o.value}
            value={o.value}
            onMouseDown={(e) => e.preventDefault()}
            onSelect={() => commit(o.value)}
            // The first row is auto-highlighted by the list; it only shows as picked once the user pressed an arrow.
            className={cn(!navigated && 'data-[selected=true]:bg-transparent data-[selected=true]:text-popover-foreground hover:bg-accent')}
          >
            {o.label}
          </CommandItem>
        ))}
      </CommandGroup>
    </CommandList>
  );

  return (
    // The list's root also wraps the input (as in the filter bar): arrow keys and Enter pressed in the input reach the
    // list through the bubbling keydown, even though the list itself is portalled into the popover.
    <Command
      shouldFilter={false}
      vimBindings={false}
      label={t('components.filter.value')}
      value={activeValue}
      onValueChange={setActiveValue}
      className="contents"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {isList && values.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {values.map((v) => (
              <Badge key={v} variant="secondary" className="gap-1">
                {v}
                <button type="button" aria-label={t('components.filter.removeValue', { value: v })} onClick={() => onChange(values.filter((x) => x !== v))}>
                  <X className="size-3" />
                </button>
              </Badge>
            ))}
          </div>
        )}
        {isMobile ? (
          // Inline on mobile: a portalled popover inside the bottom sheet can't be touch-scrolled (the sheet's
          // scroll lock swallows it) and fights the on-screen keyboard for position.
          <>
            {input}
            {listVisible && <div className="rounded-md border dark:bg-card-surface">{list}</div>}
          </>
        ) : (
          <Popover open={listVisible} onOpenChange={setOpen}>
            <PopoverAnchor asChild>{input}</PopoverAnchor>
            {/* The input is the anchor, not part of the content: with static options the list mounts during the
                input's own focus event, which Radix then treats as focus-outside and dismisses immediately. */}
            <PopoverContent className="p-0" align="start"
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              onInteractOutside={(e) => { if (e.target === inputRef.current) e.preventDefault(); }}>
              {list}
            </PopoverContent>
          </Popover>
        )}
        {showError && <p id={errorId} className="text-xs text-destructive">{error}</p>}
      </div>
    </Command>
  );
}
