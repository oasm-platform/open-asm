import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Check, Info } from 'lucide-react';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  useApiKeysControllerGrantableScopes,
  useApiKeysControllerUpdate,
  type ApiKeyDto,
  type ApiKeyPermissionType,
  type CreateApiKeyDto,
  type CreateApiKeyResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { apiMessage } from './proxy-utils';
import {
  API_KEY_DEFAULT_TTL_DAYS,
  API_KEY_MAX_TTL_DAYS,
  customExpiryBounds,
  expiryFromDate,
  expiryInDays,
  groupScopesByResource,
  invalidateApiKeyQueries,
} from './api-key-utils';
import { useCreateApiKey } from './use-create-api-key';

const NAME_MAX_LENGTH = 100;
const TTL_CHOICES = [
  ...new Set([7, 30, API_KEY_DEFAULT_TTL_DAYS, 180, API_KEY_MAX_TTL_DAYS]),
].sort((a, b) => a - b);
/** 'write' is shown as "All" and comes first; the form still starts on 'read'. */
const PRESETS = ['write', 'read', 'custom'] as const;
type Preset = (typeof PRESETS)[number];
type Level = 'none' | 'read' | 'write';
/** edit: pick a level; locked: show the preset's level, not changeable; all: granted, shown as a green tick. */
type ScopeMode = 'edit' | 'locked' | 'all';
/** 'custom' is a date the user picks, 'never' leaves expiresAt out. */
type Expiry = `${number}` | 'custom' | 'never';

interface ApiKeySheetProps {
  onOpenChange: (open: boolean) => void;
  /** Create mode: receives the new key with its plaintext token; show it once and drop it. */
  onCreated?: (created: CreateApiKeyResponseDto) => void;
  /** Edit mode: the key whose name and permissions are changed. The expiry is not editable. */
  editing?: ApiKeyDto;
}

/** The tab a key's inferred type belongs to ('all' is the 'write' preset, shown as "All"). */
const presetOfType = (type: ApiKeyPermissionType): Preset => (type === 'all' ? 'write' : type);

/**
 * Right-hand sheet that creates a key, or edits one when `editing` is given.
 * Mounted only while open, so every opening starts from a fresh form.
 */
export function ApiKeySheet({ onOpenChange, onCreated, editing }: ApiKeySheetProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const [name, setName] = useState(editing?.name ?? '');
  const [preset, setPreset] = useState<Preset>(editing ? presetOfType(editing.permissionType) : 'read');
  const [customScopes, setCustomScopes] = useState<string[]>(editing?.scopes ?? []);
  const [expiry, setExpiry] = useState<Expiry>(`${API_KEY_DEFAULT_TTL_DAYS}`);
  const [customDate, setCustomDate] = useState('');

  const {
    data: grantable,
    isLoading,
    isError,
  } = useApiKeysControllerGrantableScopes();
  const { create, isPending: isCreating } = useCreateApiKey((created) => {
    onCreated?.(created);
    onOpenChange(false);
  });
  const { mutate: update, isPending: isSaving } = useApiKeysControllerUpdate({
    mutation: {
      onSuccess: () => {
        toast.success(t('settings.apiKey.edit.done'));
        void invalidateApiKeyQueries(queryClient);
        onOpenChange(false);
      },
      onError: (error) => toast.error(apiMessage(error, t('settings.apiKey.edit.failed'))),
    },
  });
  const isPending = isCreating || isSaving;

  const scopes = grantable?.scopes ?? [];
  const groups = groupScopesByResource(scopes);
  const bounds = customExpiryBounds();

  /**
   * One level per resource: none, read or write. Write implies read, so picking
   * it also keeps {resource}.read when the user may grant it.
   */
  const setLevel = (resource: string, level: Level) =>
    setCustomScopes((current) => {
      const read = `${resource}.read`;
      const write = `${resource}.write`;
      const next = current.filter((key) => key !== read && key !== write);
      if (level === 'write' && scopes.includes(write)) next.push(write);
      if (level !== 'none' && scopes.includes(read)) next.push(read);
      return next;
    });

  const toggleExtra = (key: string, allowed: boolean) =>
    setCustomScopes((current) => {
      if (!allowed) return current.filter((item) => item !== key);
      return current.includes(key) ? current : [...current, key];
    });

  // Only validity is kept from render; the date itself is computed on submit so it is never stale.
  const expiryValid = expiry === 'never' || !!expiryToIso(expiry, customDate);
  const pickedScopes = customScopes.filter((scope) => scopes.includes(scope));
  const scopesValid = preset !== 'custom' || pickedScopes.length > 0;
  const canSubmit =
    name.trim().length > 0 && (!!editing || expiryValid) && scopesValid && !!grantable && !isPending;

  const submit = () => {
    if (editing) {
      update({
        id: editing.id,
        // Exactly one of preset or scopes, as when creating.
        data: { name: name.trim(), ...(preset === 'custom' ? { scopes: pickedScopes } : { preset }) },
      });
      return;
    }
    const expiresAt = expiryToIso(expiry, customDate);
    const body: CreateApiKeyDto = {
      name: name.trim(),
      // Exactly one of preset or scopes.
      ...(preset === 'custom' ? { scopes: pickedScopes } : { preset }),
      ...(expiresAt ? { expiresAt } : {}),
    };
    create(body);
  };

  const presetScopes = preset === 'custom' ? [] : (grantable?.presets[preset] ?? []);
  const rowGroups = preset === 'custom' ? groups : groupScopesByResource(presetScopes);

  /** What the permissions field shows: loading, an error, nothing to grant, or the tabs and rows. */
  const renderPermissions = () => {
    if (isLoading) {
      return (
        <div data-testid="api-key-scopes-skeleton" className="space-y-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      );
    }
    if (isError || !grantable) {
      return (
        <p className="text-sm text-destructive">
          {t('settings.apiKey.create.scopesLoadFailed')}
        </p>
      );
    }
    if (scopes.length === 0) {
      return (
        <p className="text-sm text-muted-foreground">
          {t('settings.apiKey.create.noScopes')}
        </p>
      );
    }
    return (
      <>
        <Tabs value={preset} onValueChange={(value) => setPreset(value as Preset)}>
          <TabsList className="w-full">
            {PRESETS.map((item) => (
              <TabsTrigger key={item} value={item} className="flex-1">
                {t(`settings.apiKey.create.preset.${item}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {/* Stacked in one grid cell: the block keeps the height of the longest
            description, so switching tabs never moves the rows below. */}
        <div className="grid text-xs text-muted-foreground">
          {PRESETS.map((item) => (
            <p
              key={item}
              aria-hidden={item !== preset}
              className={cn('col-start-1 row-start-1', item !== preset && 'invisible')}
            >
              {t(`settings.apiKey.create.preset.${item}Description`)}
            </p>
          ))}
        </div>

        <div
          className="grid gap-x-6 rounded-md border px-3 py-1 sm:grid-cols-2"
          data-testid={
            preset === 'custom' ? 'api-key-custom-scopes' : 'api-key-preset-scopes'
          }
        >
          {rowGroups.map(([resource, keys]) => (
            <ScopeRows
              key={resource}
              resource={resource}
              keys={keys}
              descriptions={grantable?.descriptions ?? {}}
              selected={preset === 'custom' ? customScopes : presetScopes}
              // Custom is editable; Read only shows its choice locked; All ticks everything
              mode={modeOf(preset)}
              onLevel={(level) => setLevel(resource, level)}
              onExtra={toggleExtra}
            />
          ))}
        </div>
      </>
    );
  };

  let submitLabel: string;
  if (editing) {
    submitLabel = isPending ? t('settings.apiKey.edit.saving') : t('common.save');
  } else {
    submitLabel = isPending
      ? t('settings.apiKey.create.creating')
      : t('settings.apiKey.create.submit');
  }

  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-lg">
        <SheetHeader className="px-4 pb-2 pt-4">
          <SheetTitle>{t(editing ? 'settings.apiKey.edit.title' : 'settings.apiKey.create.title')}</SheetTitle>
          <SheetDescription>
            {t(editing ? 'settings.apiKey.edit.description' : 'settings.apiKey.create.description')}
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-1 [scrollbar-gutter:stable]">
          <div className="space-y-2">
            <Label htmlFor="api-key-name">{t('common.name')}</Label>
            <Input
              id="api-key-name"
              value={name}
              maxLength={NAME_MAX_LENGTH}
              placeholder={t('settings.apiKey.create.namePlaceholder')}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label>{t('settings.apiKey.create.permissions')}</Label>
            {renderPermissions()}
          </div>

          {!editing && (
            <>
              <div className="space-y-2">
                <Label htmlFor="api-key-expiry">{t('settings.apiKey.create.expiry.label')}</Label>
                <Select value={expiry} onValueChange={(value) => setExpiry(value as Expiry)}>
                  <SelectTrigger id="api-key-expiry" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TTL_CHOICES.map((days) => (
                      <SelectItem key={days} value={`${days}`}>
                        {t('settings.apiKey.create.expiry.days', { days })}
                        {days === API_KEY_DEFAULT_TTL_DAYS
                          ? ` (${t('settings.apiKey.create.expiry.default')})`
                          : ''}
                      </SelectItem>
                    ))}
                    <SelectItem value="custom">{t('settings.apiKey.create.expiry.custom')}</SelectItem>
                    <SelectItem value="never">{t('settings.apiKey.create.expiry.never')}</SelectItem>
                  </SelectContent>
                </Select>
                {expiry === 'custom' && (
                  <div className="space-y-1">
                    <Input
                      type="date"
                      aria-label={t('settings.apiKey.create.expiry.customDate')}
                      value={customDate}
                      min={bounds.min}
                      max={bounds.max}
                      onChange={(event) => setCustomDate(event.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('settings.apiKey.create.expiry.customHint')}
                    </p>
                  </div>
                )}
                {expiry === 'never' && (
                  <Alert variant="destructive" data-testid="api-key-never-warning">
                    <AlertDescription>
                      {t('settings.apiKey.create.expiry.neverWarning')}
                    </AlertDescription>
                  </Alert>
                )}
              </div>

              <p className="text-xs text-muted-foreground">
                {t('settings.apiKey.create.rateLimit')}
              </p>
            </>
          )}
        </div>

        <SheetFooter className="flex-row justify-end px-4 py-3">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            {t('common.cancel')}
          </Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {submitLabel}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/** The expiry as an ISO date; nothing for a key that never expires, null for a custom date that is not valid. */
function expiryToIso(expiry: Expiry, customDate: string): string | null | undefined {
  if (expiry === 'never') return undefined;
  if (expiry === 'custom') return expiryFromDate(customDate);
  return expiryInDays(Number(expiry));
}

/** custom is editable; Read only shows its choice locked; All ticks everything. */
function modeOf(preset: Preset): ScopeMode {
  if (preset === 'custom') return 'edit';
  return preset === 'read' ? 'locked' : 'all';
}

const ROW_SELECT_CLASS =
  'h-7 w-auto gap-1 border-0 bg-transparent px-1.5 text-muted-foreground shadow-none dark:bg-transparent dark:hover:bg-transparent';

function resourceLabel(resource: string): string {
  const words = resource.replace(/[-_]/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function levelOf(resource: string, selected: string[]): Level {
  if (selected.includes(`${resource}.write`)) return 'write';
  if (selected.includes(`${resource}.read`)) return 'read';
  return 'none';
}

/** Name with an info tooltip on the left, a "None / Read / Write" select on the right. */
function ScopeRow({
  label,
  hint,
  value,
  options,
  onChange,
  disabled = false,
  granted = false,
}: {
  label: string;
  /** One tooltip line per entry, e.g. "Read: View assets". */
  hint: string[];
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  /** Shows the value but cannot change it. */
  disabled?: boolean;
  /** Replaces the select with a green tick: the preset grants this whole row. */
  granted?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 py-0.5">
      <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
        <span className="truncate">{label}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className="inline-flex text-muted-foreground"
              aria-label={hint.join('. ')}
              data-testid={`scope-hint-${label}`}
            >
              <Info className="size-3.5" />
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-64 space-y-0.5">
            {hint.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </TooltipContent>
        </Tooltip>
      </div>
      {granted ? (
        <span
          role="img"
          aria-label={label}
          data-testid={`scope-granted-${label}`}
          // Same height and padding as the select it replaces, so all tabs share one row height
          className="inline-flex h-7 items-center px-1.5"
        >
          <Check className="size-4 text-green-500" />
        </span>
      ) : (
        <Select value={value} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger aria-label={label} className={ROW_SELECT_CLASS}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

/** The rows of one resource: its none/read/write level, plus any other action it carries. */
function ScopeRows({
  resource,
  keys,
  descriptions,
  selected,
  mode,
  onLevel,
  onExtra,
}: {
  resource: string;
  keys: string[];
  /** Localized description per permission key, from the API. */
  descriptions: Record<string, string>;
  selected: string[];
  mode: ScopeMode;
  onLevel: (level: Level) => void;
  onExtra: (key: string, allowed: boolean) => void;
}) {
  const t = useT();
  const read = `${resource}.read`;
  const write = `${resource}.write`;
  const options: Array<{ value: Level; label: string }> = [
    { value: 'none', label: t('common.none') },
    ...(keys.includes(read)
      ? [{ value: 'read' as const, label: t('settings.apiKey.create.level.read') }]
      : []),
    ...(keys.includes(write)
      ? [{ value: 'write' as const, label: t('settings.apiKey.create.level.write') }]
      : []),
  ];
  const extras = keys.filter((key) => key !== read && key !== write);
  const hintFor = (key: string, levelLabel?: string): string[] => {
    const text = descriptions[key];
    // Without a description fall back to the bare key, never an empty tooltip.
    if (!text) return [key];
    return [levelLabel ? `${levelLabel}: ${text}` : text];
  };

  return (
    <>
      {options.length > 1 && (
        <ScopeRow
          label={resourceLabel(resource)}
          hint={[
            ...(keys.includes(read)
              ? hintFor(read, t('settings.apiKey.create.level.read'))
              : []),
            ...(keys.includes(write)
              ? hintFor(write, t('settings.apiKey.create.level.write'))
              : []),
          ]}
          value={levelOf(resource, selected)}
          options={options}
          onChange={(value) => onLevel(value as Level)}
          disabled={mode === 'locked'}
          granted={mode === 'all'}
        />
      )}
      {extras.map((key) => (
        <ScopeRow
          key={key}
          label={`${resourceLabel(resource)} · ${key.split('.').slice(1).join('.')}`}
          hint={hintFor(key)}
          value={selected.includes(key) ? 'allow' : 'none'}
          options={[
            { value: 'none', label: t('common.none') },
            { value: 'allow', label: t('settings.apiKey.create.level.allow') },
          ]}
          onChange={(value) => onExtra(key, value === 'allow')}
          disabled={mode === 'locked'}
          granted={mode === 'all'}
        />
      ))}
    </>
  );
}
