'use client';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ToolLogo } from '@/components/ui/tool-logo';
import { Input } from '@/components/ui/input';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { ToolConnectorConfigSheet } from '@/components/tools/tool-connector-config-sheet';
import { ToolInstallConfirmDialog } from '@/components/tools/tool-install-confirm-dialog';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import { formatCategory } from '@/pages/tools/components/format-category';
import {
  ToolType,
  useToolConfigProfilesControllerList,
  type DataKind,
  type Tool,
  type ToolCategory,
} from '@/services/apis/gen/queries';
import {
  CheckIcon,
  Download,
  LoaderCircle,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { toast } from 'sonner';
import { capabilityOf, describeKinds, KIND_LABEL, pipelineHint } from './tool-io';
import useDebounce from '@/hooks/use-debounce';
import {
  useInstallableToolSearch,
  useInstallPipelineTool,
} from './use-pipeline-tools';

/**
 * A single tool entry in the pipeline. Tools of one step run at once; a step
 * starts when every tool of the previous step is done.
 */
export interface PipelineToolEntry {
  toolId: string;
  config?: Record<string, unknown>;
  /**
   * Config the stored job took from its template, for its category only.
   * Read-only here: the API keeps it, so it is never sent.
   */
  defaults?: Record<string, unknown>;
  configProfileId?: string;
  /** Category to run the tool in; omitted → the tool's first. */
  category?: ToolCategory;
  /** Kinds of data the tool takes, best first; omitted → its own inputs. */
  input?: DataKind[];
  /** Step of the pipeline, from 1; omitted → 1. */
  stage?: number;
}

/** Sentinel select value for "the tool's own inputs". */
const DEFAULT_INPUT = 'default';

/** Highest step a tool can be moved to: one past the last used step. */
const MAX_STAGES = 10;

const stageOf = (entry: Pick<PipelineToolEntry, 'stage'>) =>
  entry.stage && entry.stage > 0 ? entry.stage : 1;

interface ToolPipelineBuilderProps {
  /** Full tool objects (with type / hasConfigProfile / isReady / logoUrl). */
  tools: Tool[];
  /** The selected entries, each with its step. */
  value: PipelineToolEntry[];
  onChange: (next: PipelineToolEntry[]) => void;
  disabled?: boolean;
  emptyMessage?: string;
  /** Tools not installed yet; each can be installed from the picker. */
  installableTools?: Tool[];
}

/**
 * Backend readiness flags. The generated `Tool` type declares
 * `hasConfigProfile` as an object, but the API returns a boolean —
 * accept both shapes (plus the `isReady` shortcut the backend computes).
 */
function getBackendHasProfile(tool: Tool): boolean {
  const raw = (tool as unknown as { hasConfigProfile?: unknown })
    .hasConfigProfile;
  if (raw === true) return true;
  if (raw && typeof raw === 'object') {
    return Object.keys(raw as Record<string, unknown>).length > 0;
  }
  return false;
}

const isFilled = (config?: Record<string, unknown>): boolean =>
  !!config && Object.keys(config).length > 0;

function hasInlineConfig(
  entry?: Pick<PipelineToolEntry, 'config'>,
): boolean {
  return isFilled(entry?.config);
}

/** True when the entry points at a profile id absent from the fetched list. */
function isProfileOrphan(
  entry: Pick<PipelineToolEntry, 'configProfileId'> | undefined,
  profileIds: readonly string[] | undefined,
): boolean {
  if (!entry?.configProfileId) return false;
  if (profileIds === undefined) return false;
  return !profileIds.includes(entry.configProfileId);
}

/** A connector is ready when it has a backend profile, an inline or template config, or a linked profile id. */
export function isPipelineToolReady(
  tool: Tool,
  entry?: PipelineToolEntry,
  knownProfileIds?: readonly string[],
): boolean {
  if (tool.type !== ToolType.connector) return true;
  if (tool.isReady === true) return true;
  if (getBackendHasProfile(tool)) return true;
  if (hasInlineConfig(entry) || isFilled(entry?.defaults)) return true;
  if (!entry?.configProfileId) return false;
  // Orphan guard: a linked id that is absent from the fetched list is NOT
  // ready (unless inline config above already resolved it). Unknown list
  // (panel never opened) preserves the old optimistic behavior.
  if (knownProfileIds !== undefined && !knownProfileIds.includes(entry.configProfileId)) {
    return false;
  }
  return true;
}

/** Every selected connector satisfies the readiness gate. Unknown tools pass through. */
export function isPipelineValid(
  value: PipelineToolEntry[],
  byId: ReadonlyMap<string, Tool>,
  knownProfilesByTool?: Readonly<Record<string, readonly string[]>>,
): boolean {
  return value.every((entry) => {
    const tool = byId.get(entry.toolId);
    if (!tool) return true;
    return isPipelineToolReady(tool, entry, knownProfilesByTool?.[entry.toolId]);
  });
}

/**
 * Profile dropdown for one tool. Mounted only when its panel is open,
 * so profiles are fetched lazily per tool.
 */
const ToolProfileSelect = memo(function ToolProfileSelect({
  toolId,
  value,
  onChange,
  disabled,
  onProfilesLoaded,
}: {
  toolId: string;
  value?: string;
  onChange: (profileId: string | undefined) => void;
  disabled?: boolean;
  onProfilesLoaded?: (toolId: string, ids: string[]) => void;
}) {
  const t = useT();
  const { data: profiles, isLoading } =
    useToolConfigProfilesControllerList(toolId);

  // The generated type is incomplete — the API returns at least id/name/isDefault.
  const profileList = (profiles ?? []) as unknown as Array<{
    id: string;
    name: string;
    isDefault?: boolean;
  }>;

  useEffect(() => {
    if (!isLoading && profiles !== undefined) {
      const ids = (
        (profiles ?? []) as unknown as Array<{ id: string }>
      ).map((p) => p.id);
      onProfilesLoaded?.(toolId, ids);
    }
  }, [isLoading, profiles, toolId, onProfilesLoaded]);

  if (isLoading) {
    return (
      <p className="text-xs text-muted-foreground">{t('projects.pipelineBuilder.loadingProfiles')}</p>
    );
  }

  const profileIds = profileList.map((p) => p.id);
  const orphan = isProfileOrphan({ configProfileId: value }, profileIds);

  if (profileList.length === 0 && !orphan) {
    return (
      <p className="text-xs text-muted-foreground">
        {t('projects.pipelineBuilder.noProfiles')}
      </p>
    );
  }

  const shortId = value ? `${value.slice(0, 8)}…` : '';

  const select = (
    <Select
      value={value ?? '__none__'}
      onValueChange={(selected) => {
        onChange(selected === '__none__' ? undefined : selected);
      }}
      disabled={disabled}
    >
      <SelectTrigger
        size="sm"
        className="w-full"
        title={orphan ? t('projects.pipelineBuilder.linkedDeletedTitle', { id: value ?? '' }) : undefined}
      >
        <SelectValue
          placeholder={
            orphan
              ? t('projects.pipelineBuilder.deletedProfile', { id: shortId })
              : t('projects.pipelineBuilder.selectProfile')
          }
        />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="__none__">{t('projects.pipelineBuilder.noProfile')}</SelectItem>
        {orphan && value && (
          <SelectItem value={value} disabled>
            {t('projects.pipelineBuilder.deletedProfile', { id: shortId })}
          </SelectItem>
        )}
        {profileList.map((p) => (
          <SelectItem key={p.id} value={p.id}>
            {p.name}
            {p.isDefault ? t('projects.pipelineBuilder.defaultSuffix') : ''}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <div className="flex flex-col gap-1.5">
      {orphan ? (
        <Tooltip>
          <TooltipTrigger asChild>{select}</TooltipTrigger>
          <TooltipContent>
            <p>{t('projects.pipelineBuilder.linkedDeletedTooltip', { id: shortId })}</p>
          </TooltipContent>
        </Tooltip>
      ) : (
        select
      )}
      {orphan && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-destructive">
            {t('projects.pipelineBuilder.linkedDeleted')}
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            {t('projects.pipelineBuilder.clear')}
          </Button>
        </div>
      )}
    </div>
  );
});

/**
 * Raw circular logo button — the PopoverAnchor / Tooltip target.
 *
 * Must forward its ref: Radix `asChild` (PopoverAnchor / TooltipTrigger)
 * clones this child and relies on the ref being attached to a DOM node.
 * Without it the anchored popover never opens (added + pending tools alike).
 */
const PipelineToolLogo = memo(
  forwardRef<
    HTMLButtonElement,
    {
      tool: Tool;
      added: boolean;
      disabled?: boolean;
      onClick: (tool: Tool) => void;
    }
  >(function PipelineToolLogo(
    { tool, added, disabled, onClick, ...rest },
    ref,
  ) {
    const t = useT();
    return (
      <button
        ref={ref}
        type="button"
        {...rest}
        className={cn(
        'group flex cursor-pointer flex-col items-center gap-2',
        disabled && 'cursor-not-allowed opacity-50',
      )}
      disabled={disabled}
      onClick={() => onClick(tool)}
      aria-pressed={added}
      aria-label={
        added
          ? t('projects.pipelineBuilder.configureAria', { name: tool.name })
          : t('projects.pipelineBuilder.addAria', { name: tool.name })
      }
    >
      <div className="relative">
        <div
          className={cn(
            'transition-all duration-300',
            !added &&
              'grayscale opacity-60 group-hover:grayscale-0 group-hover:opacity-100',
          )}
        >
          <ToolLogo
            name={tool.name}
            logoUrl={tool.logoUrl}
            size={40}
            className="rounded-full border-2 border-[var(--color-primary)]/40 group-hover:border-[var(--color-primary)]"
          />
        </div>
        {!added && (
          <div className="absolute inset-0 flex items-center justify-center rounded-full bg-black/60 opacity-0 transition-opacity duration-300 group-hover:opacity-100">
            <Plus className="size-5 text-white" />
          </div>
        )}
        {added && (
          <div className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full border-2 border-white bg-[#10b981]">
            <CheckIcon className="size-3 text-white" />
          </div>
        )}
      </div>
      <span className="text-center text-xs font-medium capitalize">
        {tool.name}
      </span>
      </button>
    );
  }),
);

/**
 * A tool that is not installed yet: opens the install dialog, and once the
 * install lands the tool moves to the installed row with its panel open.
 */
function InstallableToolLogo({
  tool,
  disabled,
  onInstalled,
}: {
  tool: Tool;
  disabled?: boolean;
  onInstalled: (toolId: string) => void;
}) {
  const t = useT();
  const install = useInstallPipelineTool();
  const [installing, setInstalling] = useState(false);

  const handleConfirm = () => {
    setInstalling(true);
    install(tool)
      .then(() => onInstalled(tool.id))
      .catch(() => undefined)
      .finally(() => setInstalling(false));
  };

  return (
    <ToolInstallConfirmDialog
      tool={tool}
      onConfirm={handleConfirm}
      trigger={
        <button
          type="button"
          className={cn(
            'group flex cursor-pointer flex-col items-center gap-2',
            (disabled || installing) && 'cursor-not-allowed opacity-50',
          )}
          disabled={disabled || installing}
          aria-label={t('projects.pipelineBuilder.installAria', { name: tool.name })}
        >
          <div className="relative">
            <div className="grayscale opacity-40 transition-all duration-300 group-hover:grayscale-0 group-hover:opacity-100">
              <ToolLogo
                name={tool.name}
                logoUrl={tool.logoUrl}
                size={40}
                className="rounded-full border-2 border-dashed border-muted-foreground/40"
              />
            </div>
            <div
              className={cn(
                'absolute inset-0 flex items-center justify-center rounded-full bg-black/60 transition-opacity duration-300',
                installing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
              )}
            >
              {installing ? (
                <LoaderCircle className="size-5 animate-spin text-white" />
              ) : (
                <Download className="size-5 text-white" />
              )}
            </div>
          </div>
          <span className="text-center text-xs font-medium capitalize text-muted-foreground">
            {tool.name}
          </span>
        </button>
      }
    />
  );
}

/**
 * The not-installed row, with its own search: it runs on the server, so it
 * still finds a tool once the catalog outgrows the first page.
 */
function InstallableToolsSection({
  tools,
  installedIds,
  disabled,
  onInstalled,
}: {
  tools: Tool[];
  installedIds: ReadonlySet<string>;
  disabled?: boolean;
  onInstalled: (toolId: string) => void;
}) {
  const t = useT();
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search.trim(), 300);
  const { results, isFetching } = useInstallableToolSearch(
    debouncedSearch,
    installedIds,
  );
  const shown = debouncedSearch ? results : tools;

  return (
    <div className="flex flex-col gap-3 border-t pt-4">
      {/* Same layout as the installed row's search above. */}
      <div className="flex items-center gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('projects.pipelineBuilder.searchInstallable')}
            aria-label={t('projects.pipelineBuilder.searchInstallableAria')}
            className="pl-8"
            disabled={disabled}
          />
          {isFetching && (
            <LoaderCircle className="absolute right-2.5 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
          )}
        </div>
        <span className="text-xs text-muted-foreground">
          {t('projects.pipelineBuilder.notInstalledHint')}
        </span>
      </div>
      {shown.length > 0 ? (
        <div className="flex flex-wrap gap-5">
          {shown.map((tool) => (
            <InstallableToolLogo
              key={tool.id}
              tool={tool}
              disabled={disabled}
              onInstalled={onInstalled}
            />
          ))}
        </div>
      ) : (
        !isFetching && (
          <p className="text-xs text-muted-foreground">
            {t('projects.pipelineBuilder.noInstallableMatch', { search: debouncedSearch })}
          </p>
        )
      )}
    </div>
  );
}

/**
 * Action panel for a selected tool: step, config profile, inline config,
 * remove. The step is saved as `needs` on the previous step's jobs, so it
 * survives the round trip (jsonb does not keep key order, `needs` does).
 */
const SelectedToolPanel = memo(function SelectedToolPanel({
  tool,
  entry,
  knownProfileIds,
  disabled,
  onClose,
  onPatchEntry,
  onRemove,
  onOpenSheet,
  onProfilesLoaded,
  stageCount,
  ioHint,
}: {
  tool: Tool;
  entry: PipelineToolEntry;
  /** Why the tool may find little to scan here (see pipelineHint). */
  ioHint?: string;
  /** Steps offered: the used ones plus one more. */
  stageCount: number;
  knownProfileIds: readonly string[] | undefined;
  disabled?: boolean;
  onClose: () => void;
  onPatchEntry: (id: string, patch: Partial<PipelineToolEntry>) => void;
  onRemove: (id: string) => void;
  onOpenSheet: (toolId: string) => void;
  onProfilesLoaded: (toolId: string, ids: string[]) => void;
}) {
  const t = useT();
  const orphan = isProfileOrphan(entry, knownProfileIds);
  const custom = hasInlineConfig(entry);
  const linked = !!entry.configProfileId && !orphan;
  const usesDefault = !custom && !linked ? getBackendHasProfile(tool) : false;
  const toolLabel = tool.name;
  const capability = capabilityOf(tool, entry.category);
  const accepted = capability?.inputs ?? [];
  const produces = capability?.produces ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium capitalize">
          {toolLabel}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          onClick={onClose}
          aria-label={t('projects.pipelineBuilder.closePanelAria', { name: toolLabel })}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {orphan ? (
          <Badge variant="destructive">{t('projects.pipelineBuilder.profileDeleted')}</Badge>
        ) : (
          linked && <Badge variant="outline">{t('projects.pipelineBuilder.profileLinked')}</Badge>
        )}
        {custom && <Badge variant="secondary">{t('projects.pipelineBuilder.custom')}</Badge>}
        {usesDefault && <Badge variant="soft">{t('projects.pipelineBuilder.usingDefault')}</Badge>}

      </div>
      <Select
        value={String(stageOf(entry))}
        onValueChange={(value) =>
          onPatchEntry(tool.id, { stage: Number(value) })
        }
        disabled={disabled}
      >
        <SelectTrigger aria-label={t('projects.pipelineBuilder.step')} className="h-8">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Array.from({ length: stageCount }, (_, i) => i + 1).map((stage) => (
            <SelectItem key={stage} value={String(stage)}>
              {t('projects.create.stepN', { n: stage })}
              {stage === 1 ? t('projects.pipelineBuilder.startsRun') : ''}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {tool.categories && tool.categories.length > 1 && (
        <Select
          value={entry.category ?? tool.categories[0].name}
          onValueChange={(value) =>
            onPatchEntry(tool.id, {
              category: value as ToolCategory,
              defaults: undefined,
            })
          }
          disabled={disabled}
        >
          <SelectTrigger aria-label={t('projects.pipelineBuilder.category')} className="h-8">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {tool.categories.map((c) => (
              <SelectItem key={c.name} value={c.name}>
                {formatCategory(c.name)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {accepted.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {t('projects.pipelineBuilder.takes', {
            kinds: describeKinds(entry.input ?? accepted),
          })}
          {produces.length > 0 &&
            ` · ${t('projects.pipelineBuilder.finds', {
              kinds: produces.map((kind) => KIND_LABEL[kind]).join(', '),
            })}`}
        </p>
      )}
      {accepted.length > 1 && (
        <Select
          value={entry.input?.[0] ?? DEFAULT_INPUT}
          onValueChange={(value) =>
            onPatchEntry(tool.id, {
              input:
                value === DEFAULT_INPUT ? undefined : [value as DataKind],
            })
          }
          disabled={disabled}
        >
          <SelectTrigger aria-label={t('projects.pipelineBuilder.input')} className="h-8">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={DEFAULT_INPUT}>
              {describeKinds(accepted).replace(/^./, (c) => c.toUpperCase())}
            </SelectItem>
            {accepted.map((kind) => (
              <SelectItem key={kind} value={kind}>
                {t('projects.pipelineBuilder.onlyKind', { kind: KIND_LABEL[kind] })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {ioHint && (
        <p className="rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">
          {ioHint}
        </p>
      )}
      <ToolProfileSelect
        toolId={tool.id}
        value={entry.configProfileId}
        onChange={(profileId) =>
          onPatchEntry(tool.id, { configProfileId: profileId })
        }
        disabled={disabled}
        onProfilesLoaded={onProfilesLoaded}
      />
      <div>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => onOpenSheet(tool.id)}
        >
          <Pencil className="mr-1 size-3" />
          {t('projects.pipelineBuilder.inlineConfig')}
        </Button>
      </div>
      <div className="flex items-center justify-end border-t pt-2">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-destructive"
          disabled={disabled}
          onClick={() => onRemove(tool.id)}
        >
          <Trash2 className="mr-1 size-3.5" />
          {t('common.remove')}
        </Button>
      </div>
    </div>
  );
});

/** Panel for a tool not yet in the pipeline — configure before adding. */
const PendingToolPanel = memo(function PendingToolPanel({
  tool,
  pending,
  disabled,
  onChangeProfile,
  onOpenSheet,
  onClose,
  onAdd,
  onProfilesLoaded,
}: {
  tool: Tool;
  pending: Partial<PipelineToolEntry> | undefined;
  disabled?: boolean;
  onChangeProfile: (toolId: string, profileId: string | undefined) => void;
  onOpenSheet: (toolId: string) => void;
  onClose: () => void;
  onAdd: (
    tool: Tool,
    config?: Record<string, unknown>,
    configProfileId?: string,
  ) => void;
  onProfilesLoaded: (toolId: string, ids: string[]) => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium capitalize">
          {tool.name}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          onClick={onClose}
          aria-label={t('projects.pipelineBuilder.closePanelAria', { name: tool.name })}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <ToolProfileSelect
        toolId={tool.id}
        value={pending?.configProfileId as string | undefined}
        onChange={(profileId) => onChangeProfile(tool.id, profileId)}
        disabled={disabled}
        onProfilesLoaded={onProfilesLoaded}
      />
      <div>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => onOpenSheet(tool.id)}
        >
          <Pencil className="mr-1 size-3" />
          {t('projects.pipelineBuilder.inlineConfig')}
        </Button>
      </div>
      <Button
        size="sm"
        disabled={disabled}
        onClick={() => {
          const cfg = pending;
          const hasProfileId = !!cfg?.configProfileId;
          const hasInline = hasInlineConfig(cfg);
          // Only tools that are not ready (connector without a backend
          // profile / inline config) need an explicit configuration choice.
          // Built-in, provider, and already-ready connectors add directly.
          if (!isPipelineToolReady(tool, cfg as PipelineToolEntry | undefined) && !hasProfileId && !hasInline) {
            toast.info(t('projects.pipelineBuilder.configFirst'));
            return;
          }
          onAdd(
            tool,
            hasInline ? cfg?.config : undefined,
            hasProfileId ? cfg?.configProfileId : undefined,
          );
        }}
      >
        {t('projects.pipelineBuilder.addToPipeline')}
      </Button>
    </div>
  );
});

/** Missing installed tool circle + its remove popover. */
const MissingToolPopover = memo(function MissingToolPopover({
  toolId,
  open,
  disabled,
  onOpenChange,
  onToggle,
  onRemove,
}: {
  toolId: string;
  open: boolean;
  disabled?: boolean;
  onOpenChange: (toolId: string, open: boolean) => void;
  onToggle: (toolId: string) => void;
  onRemove: (id: string) => void;
}) {
  const t = useT();
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => onOpenChange(toolId, nextOpen)}
    >
      <PopoverAnchor asChild>
        <button
          type="button"
          className="group flex cursor-pointer flex-col items-center gap-2"
          disabled={disabled}
          onClick={() => !disabled && onToggle(toolId)}
          aria-pressed
          aria-label={t('projects.pipelineBuilder.configureAria', { name: toolId })}
        >
          <div className="relative">
            <span className="flex size-10 items-center justify-center rounded-full border-2 border-[var(--color-primary)]/40 text-sm font-semibold uppercase group-hover:border-[var(--color-primary)]">
              {toolId.charAt(0)}
            </span>
            <span className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full border-2 border-white bg-[#10b981]">
              <CheckIcon className="size-3 text-white" />
            </span>
          </div>
          <span className="max-w-20 truncate text-center text-xs font-medium">
            {toolId}
          </span>
        </button>
      </PopoverAnchor>
      <PopoverContent side="bottom" align="center" className="w-72">
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            {t('projects.pipelineBuilder.missingTool')}
          </p>
          <div className="flex items-center justify-end border-t pt-2">
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-destructive"
              disabled={disabled}
              onClick={() => onRemove(toolId)}
            >
              <Trash2 className="mr-1 size-3.5" />
              {t('common.remove')}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
});

/**
 * Shared Option B pipeline builder for project tool selection.
 * Circular logo grid (old ToolSelector look): click an unselected logo to
 * add it (blocked connectors open the inline config sheet first), click a
 * selected logo to open its action panel (profile, inline config, remove).
 * The selected tools are saved as jobs with no `needs`, so they run in
 * parallel — there is deliberately no ordering control.
 */
/** The pipeline read left to right: each step and the tools it runs. */
function PipelineStages({
  value,
  tools,
}: {
  value: PipelineToolEntry[];
  tools: Tool[];
}) {
  const t = useT();
  const names = new Map(tools.map((tool) => [tool.id, tool.name]));
  const stages = [...new Set(value.map(stageOf))].sort((a, b) => a - b);
  return (
    <ol
      className="flex flex-wrap items-center gap-2 text-xs"
      aria-label={t('projects.pipelineBuilder.order')}
    >
      {stages.map((stage, index) => (
        <li key={stage} className="flex items-center gap-2">
          {index > 0 && <span className="text-muted-foreground">→</span>}
          <span className="flex items-center gap-1 rounded-md border bg-muted/40 px-2 py-1">
            <span className="font-medium text-muted-foreground">{index + 1}</span>
            {value
              .filter((entry) => stageOf(entry) === stage)
              .map((entry) => names.get(entry.toolId) ?? t('projects.pipelineBuilder.unknownTool'))
              .join(', ')}
          </span>
        </li>
      ))}
    </ol>
  );
}

function ToolPipelineBuilderComponent({
  tools,
  value,
  onChange,
  disabled = false,
  emptyMessage,
  installableTools = [],
}: ToolPipelineBuilderProps) {
  const t = useT();
  const [search, setSearch] = useState('');
  // Only one selected-tool panel open at a time (tool id).
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sheetToolId, setSheetToolId] = useState<string | null>(null);
  // Inline config for tools not yet in the pipeline (pending configuration).
  const [pendingConfig, setPendingConfig] = useState<
    Record<string, Partial<PipelineToolEntry>>
  >({});
  // Fetched profile ids per tool (filled lazily when a panel opens).
  // Used for orphan detection in badges + the readiness gate.
  const [knownProfilesByTool, setKnownProfilesByTool] = useState<
    Record<string, string[]>
  >({});

  const handleProfilesLoaded = useCallback((toolId: string, ids: string[]) => {
    setKnownProfilesByTool((prev) => {
      const prevIds = prev[toolId];
      if (
        prevIds !== undefined &&
        prevIds.length === ids.length &&
        prevIds.every((id, i) => id === ids[i])
      ) {
        return prev;
      }
      return { ...prev, [toolId]: ids };
    });
  }, []);

  const byId = useMemo(() => new Map(tools.map((t) => [t.id, t])), [tools]);
  const entryById = useMemo(
    () => new Map(value.map((e) => [e.toolId, e])),
    [value],
  );
  // What the tools of the earlier steps find, for each tool's hint.
  const ioHintFor = useCallback(
    (entry: PipelineToolEntry, tool: Tool) => {
      const earlier = value
        .filter((other) => stageOf(other) < stageOf(entry))
        .flatMap((other) => {
          const otherTool = byId.get(other.toolId);
          return otherTool
            ? (capabilityOf(otherTool, other.category)?.produces ?? [])
            : [];
        });
      const inputs =
        entry.input ?? capabilityOf(tool, entry.category)?.inputs ?? [];
      return pipelineHint(inputs, earlier);
    },
    [value, byId],
  );
  // The used steps plus one more, so a tool can always move after the rest.
  const stageCount = useMemo(
    () => Math.min(MAX_STAGES, Math.max(1, ...value.map(stageOf)) + 1),
    [value],
  );
  const filteredTools = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return tools;
    return tools.filter((t) => t.name.toLowerCase().includes(query));
  }, [tools, search]);
  const installedIds = useMemo(
    () => new Set(tools.map((t) => t.id)),
    [tools],
  );

  // Selected entries whose tool is no longer in the installed list —
  // still rendered (as fallback circles) so they stay removable.
  const missingEntries = useMemo(
    () => value.filter((e) => !byId.get(e.toolId)),
    [value, byId],
  );

  const allValid = useMemo(
    () => isPipelineValid(value, byId, knownProfilesByTool),
    [value, byId, knownProfilesByTool],
  );

  const sheetTool = sheetToolId ? byId.get(sheetToolId) : undefined;
  const sheetEntry = sheetToolId ? entryById.get(sheetToolId) : undefined;
  // Memoized: the form resets what was typed when it gets a new object.
  const sheetConfig = useMemo(
    () => sheetEntry && { ...sheetEntry.defaults, ...sheetEntry.config },
    [sheetEntry],
  );

  const patchEntry = useCallback(
    (id: string, patch: Partial<PipelineToolEntry>) => {
      onChange(value.map((e) => (e.toolId === id ? { ...e, ...patch } : e)));
    },
    [onChange, value],
  );

  const handleAdd = useCallback(
    (
      tool: Tool,
      config?: Record<string, unknown>,
      configProfileId?: string,
    ) => {
      if (disabled || entryById.has(tool.id)) return;
      onChange([
        ...value,
        {
          toolId: tool.id,
          ...(config ? { config } : {}),
          ...(configProfileId ? { configProfileId } : {}),
        },
      ]);
      setActiveId(tool.id);
      // Clear pending config for this tool since it's now in the pipeline.
      if (pendingConfig[tool.id]) {
        setPendingConfig((prev) => {
          const next = { ...prev };
          delete next[tool.id];
          return next;
        });
      }
    },
    [disabled, entryById, onChange, value, pendingConfig],
  );

  // Configure-then-add: when the sheet submits for a pending tool (not in
  // pipeline), add it with the config. For existing entries, just patch.
  const handleSheetSubmit = useCallback(
    (tool: Tool, config: Record<string, unknown>) => {
      if (entryById.has(tool.id)) {
        patchEntry(tool.id, { config });
      } else {
        handleAdd(tool, config);
      }
      setSheetToolId(null);
    },
    [entryById, patchEntry, handleAdd],
  );

  const handleRemove = useCallback(
    (id: string) => {
      onChange(value.filter((e) => e.toolId !== id));
      setActiveId((prev) => (prev === id ? null : prev));
      if (sheetToolId === id) setSheetToolId(null);
    },
    [onChange, value, sheetToolId],
  );

  /**
   * Logo click behavior (never an instant toggle):
   * - unselected → open panel (configure first, then add);
   * - selected → open/close its action panel.
   */
  const handleLogoClick = useCallback(
    (tool: Tool) => {
      if (disabled) return;
      // Both added and pending tools toggle their panel open/closed.
      setActiveId((prev) => (prev === tool.id ? null : tool.id));
    },
    [disabled],
  );

  const handleCloseActive = useCallback(() => setActiveId(null), []);

  const handleOpenSheet = useCallback(
    (toolId: string) => setSheetToolId(toolId),
    [],
  );

  const handlePendingProfileChange = useCallback(
    (toolId: string, profileId: string | undefined) => {
      setPendingConfig((prev) => ({
        ...prev,
        [toolId]: { ...prev[toolId], configProfileId: profileId },
      }));
    },
    [],
  );

  const handleMissingOpenChange = useCallback(
    (toolId: string, open: boolean) => setActiveId(open ? toolId : null),
    [],
  );

  const handleMissingToggle = useCallback((toolId: string) => {
    setActiveId((prev) => (prev === toolId ? null : toolId));
  }, []);

  /** Circular logo button wrapped with a blocked-tool tooltip when needed. */
  const renderLogoButton = (tool: Tool) => {
    const entry = entryById.get(tool.id);
    const added = !!entry;
    const ready = isPipelineToolReady(tool, entry, knownProfilesByTool[tool.id]);
    const blocked = !added && !ready;

    const button = (
      <PipelineToolLogo
        tool={tool}
        added={added}
        disabled={disabled}
        onClick={handleLogoClick}
      />
    );

    if (blocked && !disabled) {
      return (
        <Tooltip key={tool.id}>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent>
            <p>{t('projects.pipelineBuilder.blocked')}</p>
          </TooltipContent>
        </Tooltip>
      );
    }
    return <span key={tool.id}>{button}</span>;
  };

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <div className="relative max-w-xs flex-1">
            <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setActiveId(null);
              }}
              placeholder={t('projects.pipelineBuilder.searchInstalled')}
              className="pl-8"
              disabled={disabled}
            />
          </div>
          <span className="text-xs text-muted-foreground">
            {t('projects.runDialog.selected', { n: value.length })}
            {value.length > 0 && stageCount <= 2 ? t('projects.pipelineBuilder.parallel') : ''}
          </span>
        </div>

        {tools.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {installableTools.length > 0
              ? t('projects.pipelineBuilder.noInstalledYet')
              : (emptyMessage ?? t('projects.pipelineBuilder.noScanningTools'))}
          </p>
        )}
        <div className="flex flex-wrap gap-5">
          {filteredTools.map((tool) => {
            const added = entryById.has(tool.id);
            if (!added) {
              // Pending tool: show Popover panel when active.
              if (activeId === tool.id) {
                return (
                  <Popover
                    key={tool.id}
                    open
                    onOpenChange={(open) =>
                      setActiveId(open ? tool.id : null)
                    }
                  >
                    <PopoverAnchor asChild>
                      <PipelineToolLogo
                        tool={tool}
                        added={added}
                        disabled={disabled}
                        onClick={handleLogoClick}
                      />
                    </PopoverAnchor>
                    <PopoverContent
                      side="bottom"
                      align="center"
                      className="w-72"
                    >
                      <PendingToolPanel
                        tool={tool}
                        pending={pendingConfig[tool.id]}
                        disabled={disabled}
                        onChangeProfile={handlePendingProfileChange}
                        onOpenSheet={handleOpenSheet}
                        onClose={handleCloseActive}
                        onAdd={handleAdd}
                        onProfilesLoaded={handleProfilesLoaded}
                      />
                    </PopoverContent>
                  </Popover>
                );
              }
              return renderLogoButton(tool);
            }
            const entry = entryById.get(tool.id);
            if (!entry) return renderLogoButton(tool);
            return (
              <Popover
                key={tool.id}
                open={activeId === tool.id}
                onOpenChange={(open) =>
                  setActiveId(open ? tool.id : null)
                }
              >
                <PopoverAnchor asChild>
                  <PipelineToolLogo
                    tool={tool}
                    added={added}
                    disabled={disabled}
                    onClick={handleLogoClick}
                  />
                </PopoverAnchor>
                <PopoverContent side="bottom" align="center" className="w-72">
                  <SelectedToolPanel
                    tool={tool}
                    entry={entry}
                    stageCount={stageCount}
                    knownProfileIds={knownProfilesByTool[tool.id]}
                    disabled={disabled}
                    onClose={handleCloseActive}
                    onPatchEntry={patchEntry}
                    onRemove={handleRemove}
                    onOpenSheet={handleOpenSheet}
                    onProfilesLoaded={handleProfilesLoaded}
                    ioHint={ioHintFor(entry, tool)}
                  />
                </PopoverContent>
              </Popover>
            );
          })}
          {missingEntries.map((entry) => {
            return (
              <MissingToolPopover
                key={entry.toolId}
                toolId={entry.toolId}
                open={activeId === entry.toolId}
                disabled={disabled}
                onOpenChange={handleMissingOpenChange}
                onToggle={handleMissingToggle}
                onRemove={handleRemove}
              />
            );
          })}
        </div>
        {installableTools.length > 0 && (
          <InstallableToolsSection
            tools={installableTools}
            installedIds={installedIds}
            disabled={disabled}
            onInstalled={setActiveId}
          />
        )}
        {stageCount > 2 && <PipelineStages value={value} tools={tools} />}
        {tools.length > 0 && filteredTools.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {t('projects.pipelineBuilder.noMatch', { search: search.trim() })}
          </p>
        )}
        {!allValid && value.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {t('projects.pipelineBuilder.needsConfig')}
          </p>
        )}
      </div>

      {/* Inline config sheet — unified API: mode="inline" + onInlineSubmit */}
      {sheetTool && (
        <ToolConnectorConfigSheet
          open
          onOpenChange={(open) => {
            if (!open) setSheetToolId(null);
          }}
          tool={sheetTool}
          mode="inline"
          defaultConfig={sheetConfig}
          onInlineSubmit={(config) => {
            if (sheetTool) handleSheetSubmit(sheetTool, config);
          }}
        />
      )}
    </TooltipProvider>
  );
}

export const ToolPipelineBuilder = memo(ToolPipelineBuilderComponent);
