import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import useDebounce from '@/hooks/use-debounce';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import { useAssetsControllerGetHostAssets } from '@/services/apis/gen/queries';
import { Check, ChevronsUpDown, Loader2 } from 'lucide-react';
import { useState, type ComponentProps } from 'react';

const PICKER_LIMIT = 20;
const SEARCH_DEBOUNCE_MS = 300;

interface Option {
  id: string;
  label: string;
}

/** Props `FormControl` passes down (id, aria-*), applied to the trigger button. */
type TriggerProps = Omit<ComponentProps<'button'>, 'value' | 'onChange' | 'onSelect'>;

interface SearchSelectProps extends TriggerProps {
  value?: string;
  /** Label of the picked option, kept by the parent so a later search cannot lose it. */
  selectedLabel?: string;
  placeholder: string;
  searchPlaceholder: string;
  emptyText: string;
  options: Option[];
  isLoading: boolean;
  search: string;
  onSearchChange: (search: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (option: Option) => void;
}

/** Single-select dropdown searched on the server; the parent owns the query. */
function SearchSelect({
  value,
  selectedLabel,
  placeholder,
  searchPlaceholder,
  emptyText,
  options,
  isLoading,
  search,
  onSearchChange,
  open,
  onOpenChange,
  onSelect,
  ...triggerProps
}: SearchSelectProps) {
  const t = useT();
  const handleOpenChange = (isOpen: boolean) => {
    onOpenChange(isOpen);
    if (!isOpen) onSearchChange('');
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          {...triggerProps}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="w-full justify-between font-normal aria-invalid:border-destructive"
        >
          <span className={cn('truncate', !value && 'text-muted-foreground')}>
            {value ? selectedLabel : placeholder}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start" sideOffset={4}>
        <Command shouldFilter={false}>
          <CommandInput placeholder={searchPlaceholder} value={search} onValueChange={onSearchChange} />
          <CommandList className="max-h-64">
            {isLoading ? (
              <CommandEmpty className="flex items-center justify-center gap-2 py-6 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                {t('common.loading')}
              </CommandEmpty>
            ) : options.length > 0 ? (
              options.map((option) => (
                <CommandItem
                  key={option.id}
                  value={option.id}
                  onSelect={() => {
                    onSelect(option);
                    handleOpenChange(false);
                  }}
                  className="flex items-center gap-2"
                >
                  <span className="flex-1 truncate">{option.label}</span>
                  {option.id === value && <Check className="size-4 shrink-0 text-primary" />}
                </CommandItem>
              ))
            ) : (
              <CommandEmpty>{emptyText}</CommandEmpty>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

interface PickerProps extends TriggerProps {
  value?: string;
  /** Label of a value picked before the dropdown opened (a pre-filled asset). */
  initialLabel?: string;
  onChange: (assetId: string) => void;
}

/**
 * Host dropdown (the Hosts tab: `assets.id`, hosts without services
 * included). The list loads only while the dropdown is open.
 */
export function HostPicker({ value, initialLabel, onChange, ...triggerProps }: PickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [pickedLabel, setPickedLabel] = useState(initialLabel);
  const debounced = useDebounce(search, SEARCH_DEBOUNCE_MS);
  const { data, isLoading } = useAssetsControllerGetHostAssets(
    { value: debounced || undefined, limit: PICKER_LIMIT },
    { query: { enabled: open } },
  );

  return (
    <SearchSelect
      {...triggerProps}
      value={value}
      selectedLabel={pickedLabel}
      placeholder={t('vulnerabilities.create.assetPlaceholder')}
      searchPlaceholder={t('vulnerabilities.create.assetSearch')}
      emptyText={t('vulnerabilities.create.noAssets')}
      options={(data?.data ?? []).map((asset) => ({ id: asset.id, label: asset.host }))}
      isLoading={isLoading}
      search={search}
      onSearchChange={setSearch}
      open={open}
      onOpenChange={setOpen}
      onSelect={(option) => {
        setPickedLabel(option.label);
        onChange(option.id);
      }}
    />
  );
}
