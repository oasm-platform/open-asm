import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from '@/components/ui/pagination';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import { usePermission } from '@/hooks/usePermission';
import { formatDate, fromNow } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import {
  useApiKeysControllerList,
  useApiKeysControllerListWorkspace,
  useApiKeysControllerDisable,
  useApiKeysControllerEnable,
  useApiKeysControllerRemove,
  useWorkspacesControllerGetWorkspaceMembers,
  type ApiKeyDto,
  type ApiKeyPermissionType,
  type ApiKeyStatus,
  type CreateApiKeyResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { useSession } from '@/utils/authClient';
import {
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  PowerOff,
  Search,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ApiKeyTokenReveal } from './api-key-token-reveal';
import { invalidateApiKeyQueries, isUnused, tokenHint } from './api-key-utils';
import { ApiKeySheet } from './api-key-sheet';
import { useDebouncedValue } from './use-debounced-value';
import { apiMessage } from './proxy-utils';

const WORKSPACE_PAGE_SIZE = 20;
const ALL = 'all';
const STATUSES: ApiKeyStatus[] = ['active', 'disabled', 'expired'];
const SEARCH_DEBOUNCE_MS = 300;
type StatusFilter = typeof ALL | ApiKeyStatus;
type KeysTab = 'mine' | 'workspace';

/**
 * Personal API keys: the caller's own keys, and for members holding
 * apikey.manage a second tab with every key in the workspace.
 */
export default function ApiKeysSettings() {
  const t = useT();
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  const { hasPermission } = usePermission();
  const canManage = hasPermission('apikey.manage');
  const [tab, setTab] = useState<KeysTab>('mine');
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<StatusFilter>(ALL);
  const [memberId, setMemberId] = useState(ALL);
  // The workspace list is filtered by the server, so its search waits for a pause in typing.
  const debouncedSearch = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS);
  // The plaintext token of the key just created; dropping this state discards it.
  const [created, setCreated] = useState<CreateApiKeyResponseDto | null>(null);

  if (!selectedWorkspaceId) {
    return (
      <div className="space-y-4">
        <Card>
          <CardContent className="py-10">
            <p className="text-center text-muted-foreground">
              {t('settings.apiKey.noWorkspace')}
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const toolbar = (
    <KeysToolbar
      search={search}
      onSearch={setSearch}
      status={status}
      onStatus={setStatus}
      onCreate={() => setCreating(true)}
    >
      {canManage && tab === 'workspace' && (
        <MemberFilter value={memberId} onChange={setMemberId} />
      )}
    </KeysToolbar>
  );

  return (
    <div className="space-y-4">
      {canManage ? (
        <Tabs value={tab} onValueChange={(value) => setTab(value as KeysTab)}>
          <TabsList>
            <TabsTrigger value="mine">{t('settings.apiKey.tabs.mine')}</TabsTrigger>
            <TabsTrigger value="workspace">{t('settings.apiKey.tabs.workspace')}</TabsTrigger>
          </TabsList>
          {toolbar}
          <TabsContent value="mine" className="pt-2">
            <MyKeys search={search} status={status} />
          </TabsContent>
          <TabsContent value="workspace" className="pt-2">
            {/* Remounted on a filter change so the page starts again at 1 */}
            <WorkspaceKeys
              key={`${debouncedSearch}|${status}|${memberId}`}
              search={debouncedSearch}
              status={status}
              memberId={memberId}
            />
          </TabsContent>
        </Tabs>
      ) : (
        <>
          {toolbar}
          <MyKeys search={search} status={status} />
        </>
      )}

      {creating && (
        <ApiKeySheet
          onOpenChange={setCreating}
          onCreated={(response) => setCreated(response)}
        />
      )}

      {created && (
        <Dialog open onOpenChange={(open) => !open && setCreated(null)}>
          <DialogContent
            // A stray click must not throw the only copy of the token away.
            onInteractOutside={(event) => event.preventDefault()}
          >
            <DialogHeader>
              <DialogTitle>{t('settings.apiKey.reveal.title')}</DialogTitle>
              <DialogDescription>
                {t('settings.apiKey.reveal.description', { name: created.apiKey.name })}
              </DialogDescription>
            </DialogHeader>
            <ApiKeyTokenReveal token={created.token} onDone={() => setCreated(null)} />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

interface KeysToolbarProps {
  search: string;
  onSearch: (value: string) => void;
  status: StatusFilter;
  onStatus: (value: StatusFilter) => void;
  onCreate: () => void;
  /** Extra filters, e.g. the member filter of the workspace tab. */
  children?: React.ReactNode;
}

/** Search, status filter and the create button in one row. */
function KeysToolbar({ search, onSearch, status, onStatus, onCreate, children }: KeysToolbarProps) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-2">
      <div className="relative w-full sm:w-72">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          className="h-9 pl-8"
          value={search}
          maxLength={100}
          placeholder={t('settings.apiKey.search')}
          aria-label={t('settings.apiKey.search')}
          onChange={(event) => onSearch(event.target.value)}
        />
      </div>
      <Select value={status} onValueChange={(value) => onStatus(value as StatusFilter)}>
        <SelectTrigger className="h-9 w-[170px]" aria-label={t('common.status')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{t('settings.apiKey.filter.allStatuses')}</SelectItem>
          {STATUSES.map((item) => (
            <SelectItem key={item} value={item}>
              {t(`settings.apiKey.status.${item}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {children}
      <Button className="ml-auto" onClick={onCreate}>
        <Plus />
        {t('settings.apiKey.create.button')}
      </Button>
    </div>
  );
}

function MemberFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useT();
  const { hasPermission } = usePermission();
  // The filter needs the member list, which needs member.read.
  const { data: members } = useWorkspacesControllerGetWorkspaceMembers({
    query: { enabled: hasPermission('member.read') },
  });
  if (!members || members.length === 0) return null;

  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-9 w-[200px]" aria-label={t('settings.apiKey.filter.member')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{t('settings.apiKey.filter.all')}</SelectItem>
        {members.map((member) => (
          <SelectItem key={member.id} value={member.id}>
            {member.user?.name ?? member.id}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The caller's own keys are not paginated, so search and status filter here. */
function MyKeys({ search, status }: { search: string; status: StatusFilter }) {
  const t = useT();
  const { data, isLoading, isError } = useApiKeysControllerList();

  const needle = search.trim().toLowerCase();
  const keys = data?.filter(
    (key) =>
      (status === ALL || key.status === status) &&
      (needle === '' ||
        key.name.toLowerCase().includes(needle) ||
        tokenHint(key).toLowerCase().includes(needle)),
  );

  return (
    <ApiKeyList
      keys={keys}
      isLoading={isLoading}
      isError={isError}
      filtered={needle !== '' || status !== ALL}
      emptyTitle={t('settings.apiKey.empty.title')}
      emptyDescription={t('settings.apiKey.empty.description')}
    />
  );
}

/** Search, status and member are filtered by the server; this only pages. */
function WorkspaceKeys({
  search,
  status,
  memberId,
}: {
  search: string;
  status: StatusFilter;
  memberId: string;
}) {
  const t = useT();
  const [page, setPage] = useState(1);

  const { data, isLoading, isError } = useApiKeysControllerListWorkspace({
    page,
    limit: WORKSPACE_PAGE_SIZE,
    ...(memberId !== ALL && { memberId }),
    ...(search !== '' && { search }),
    ...(status !== ALL && { status }),
  });
  // An empty list reports 0 pages; there is still a page 1 to show.
  const pageCount = Math.max(1, data?.pageCount ?? 1);

  // A bulk delete can empty the last page; step back so the user never sits on an empty page without pagination.
  useEffect(() => {
    if (data && page > pageCount) setPage(Math.max(1, pageCount));
  }, [data, page, pageCount]);

  return (
    <div className="space-y-4">
      <ApiKeyList
        keys={data?.data}
        isLoading={isLoading}
        isError={isError}
        filtered={search !== '' || status !== ALL || memberId !== ALL}
        emptyTitle={t('settings.apiKey.workspaceEmpty.title')}
        emptyDescription={t('settings.apiKey.workspaceEmpty.description')}
      />

      {pageCount > 1 && (
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious
                href="#"
                onClick={(event) => {
                  event.preventDefault();
                  setPage(page - 1);
                }}
                className={page <= 1 ? 'pointer-events-none opacity-50' : ''}
              />
            </PaginationItem>
            <PaginationItem className="px-2 text-sm text-muted-foreground">
              {t('settings.apiKey.pageOf', { page, pageCount })}
            </PaginationItem>
            <PaginationItem>
              <PaginationNext
                href="#"
                onClick={(event) => {
                  event.preventDefault();
                  setPage(page + 1);
                }}
                className={page >= pageCount ? 'pointer-events-none opacity-50' : ''}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}
    </div>
  );
}

interface ApiKeyListProps {
  keys: ApiKeyDto[] | undefined;
  isLoading: boolean;
  isError: boolean;
  /** A filter is active: an empty list means "no match", not "no keys yet". */
  filtered: boolean;
  emptyTitle: string;
  emptyDescription: string;
}

function ApiKeyList({
  keys,
  isLoading,
  isError,
  filtered,
  emptyTitle,
  emptyDescription,
}: ApiKeyListProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const { mutate: disableMany, isPending: isDisabling } = useApiKeysControllerDisable();
  const { mutate: removeMany, isPending: isRemoving } = useApiKeysControllerRemove();

  // Derived from what is on screen, so a key a filter or a page change hides drops out of the selection.
  const selectedIds = (keys ?? []).filter((key) => selected.has(key.id)).map((key) => key.id);
  const allSelected = !!keys && keys.length > 0 && selectedIds.length === keys.length;
  const someSelected = selectedIds.length > 0 && !allSelected;
  const busy = isDisabling || isRemoving;

  const toggleAll = (checked: boolean) =>
    setSelected(checked ? new Set((keys ?? []).map((key) => key.id)) : new Set());
  const toggleOne = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });

  const afterBulk = (message: string) => {
    toast.success(message);
    setSelected(new Set());
    void invalidateApiKeyQueries(queryClient);
  };
  const disableSelected = () =>
    disableMany(
      { data: { ids: selectedIds } },
      {
        onSuccess: (result) => afterBulk(t('settings.apiKey.bulk.disabledDone', { count: result.count })),
        onError: (error) => toast.error(apiMessage(error, t('settings.apiKey.disable.failed'))),
      },
    );
  const deleteSelected = () =>
    removeMany(
      { data: { ids: selectedIds } },
      {
        onSuccess: (result) => afterBulk(t('settings.apiKey.bulk.deletedDone', { count: result.count })),
        onError: (error) => toast.error(apiMessage(error, t('settings.apiKey.delete.failed'))),
      },
    );

  if (isLoading) {
    return (
      <div data-testid="api-keys-skeleton" className="space-y-2">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-20 w-full" />
        ))}
      </div>
    );
  }
  if (isError) {
    return <p className="text-sm text-destructive">{t('settings.apiKey.loadFailed')}</p>;
  }
  if (!keys || keys.length === 0) {
    if (filtered) {
      return (
        <p data-testid="api-keys-no-match" className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          {t('settings.apiKey.noMatch')}
        </p>
      );
    }
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed p-8 text-center">
        <KeyRound className="size-8 text-muted-foreground" aria-hidden />
        <p className="font-medium">{emptyTitle}</p>
        <p className="text-sm text-muted-foreground">{emptyDescription}</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* One general note: which permissions were lost is deliberately not listed. */}
      {keys.some((key) => key.isDegraded) && (
        <Alert data-testid="api-key-degraded-note">
          <TriangleAlert />
          <AlertDescription>{t('settings.apiKey.degradedNote')}</AlertDescription>
        </Alert>
      )}
      {selectedIds.length > 0 && (
        <div
          data-testid="api-keys-bulk-bar"
          className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2"
        >
          <span className="text-sm font-medium">
            {t('settings.apiKey.bulk.selected', { count: selectedIds.length })}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={disableSelected} disabled={busy}>
              <PowerOff />
              {t('settings.apiKey.actions.disable')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="text-destructive"
              onClick={() => setConfirmingDelete(true)}
              disabled={busy}
            >
              <Trash2 />
              {t('common.delete')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())} disabled={busy}>
              {t('settings.apiKey.bulk.clear')}
            </Button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title={t('settings.apiKey.bulk.deleteTitle')}
        description={t('settings.apiKey.bulk.deleteDescription', { count: selectedIds.length })}
        confirmText={t('settings.apiKey.bulk.deleteConfirm')}
        onConfirm={deleteSelected}
        disabled={busy}
      />
      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <Checkbox
                  checked={allSelected || (someSelected && 'indeterminate')}
                  onCheckedChange={(checked) => toggleAll(checked === true)}
                  aria-label={t('settings.apiKey.bulk.selectAll')}
                />
              </TableHead>
              <TableHead>{t('common.name')}</TableHead>
              <TableHead>{t('settings.apiKey.columns.key')}</TableHead>
              <TableHead>{t('common.status')}</TableHead>
              <TableHead>{t('settings.apiKey.create.permissions')}</TableHead>
              <TableHead>{t('settings.apiKey.columns.createdBy')}</TableHead>
              <TableHead>{t('settings.apiKey.columns.created')}</TableHead>
              <TableHead>{t('settings.apiKey.columns.expires')}</TableHead>
              <TableHead>{t('settings.apiKey.columns.lastUsed')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.map((key) => (
              <ApiKeyRow
                key={key.id}
                apiKey={key}
                selected={selected.has(key.id)}
                onSelectedChange={(checked) => toggleOne(key.id, checked)}
              />
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

const STATUS_TONE = {
  active: 'success',
  disabled: 'neutral',
  expired: 'warning',
} as const;

/** The preset the key was most likely made with, as the label key of the create sheet's tabs. */
const PERMISSION_LABEL: Record<ApiKeyPermissionType, string> = {
  all: 'settings.apiKey.create.preset.write',
  read: 'settings.apiKey.create.preset.read',
  custom: 'settings.apiKey.create.preset.custom',
};

function ApiKeyRow({
  apiKey,
  selected,
  onSelectedChange,
}: {
  apiKey: ApiKeyDto;
  selected: boolean;
  onSelectedChange: (checked: boolean) => void;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { mutate: disable, isPending: isDisabling } = useApiKeysControllerDisable();
  const { mutate: enable, isPending: isEnabling } = useApiKeysControllerEnable();
  const { mutate: remove, isPending: isRemoving } = useApiKeysControllerRemove();
  const isPending = isDisabling || isEnabling || isRemoving;

  const isActive = apiKey.status === 'active';
  // Only the owner edits a key (the server refuses anyone else); an expired key cannot be switched on again.
  const canEdit = session?.user?.id === apiKey.owner.id;
  const canToggle = apiKey.status !== 'expired';
  // Only what the owner can use right now; lost permissions are not shown.
  const scopes = apiKey.effectiveScopes;

  const done = (message: string) => {
    toast.success(message);
    void invalidateApiKeyQueries(queryClient);
  };
  const onToggle = () => {
    const enabling = apiKey.status === 'disabled';
    (enabling ? enable : disable)(
      { data: { ids: [apiKey.id] } },
      {
        onSuccess: () =>
          done(t(enabling ? 'settings.apiKey.enable.done' : 'settings.apiKey.disable.done')),
        onError: (error) =>
          toast.error(
            apiMessage(
              error,
              t(enabling ? 'settings.apiKey.enable.failed' : 'settings.apiKey.disable.failed'),
            ),
          ),
      },
    );
  };
  const onDelete = () =>
    remove(
      { data: { ids: [apiKey.id] } },
      {
        onSuccess: () => done(t('settings.apiKey.delete.done')),
        onError: (error) =>
          toast.error(apiMessage(error, t('settings.apiKey.delete.failed'))),
      },
    );

  return (
    <TableRow
      data-testid="api-key-row"
      data-state={selected ? 'selected' : undefined}
      className={isActive ? '' : 'opacity-70'}
    >
      <TableCell className="w-10">
        <Checkbox
          checked={selected}
          onCheckedChange={(checked) => onSelectedChange(checked === true)}
          aria-label={t('settings.apiKey.bulk.selectRow', { name: apiKey.name })}
        />
      </TableCell>
      <TableCell className="align-middle">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{apiKey.name}</span>
          {isActive && scopes.length === 0 && (
            <Badge tone="warning" appearance="outline">
              {t('settings.apiKey.noPermissions')}
            </Badge>
          )}
          {isUnused(apiKey) && (
            <Badge tone="warning" appearance="outline">
              {t('settings.apiKey.unused')}
            </Badge>
          )}
        </div>
      </TableCell>

      <TableCell className="align-middle font-mono text-xs whitespace-nowrap text-muted-foreground">
        {tokenHint(apiKey)}
      </TableCell>

      <TableCell className="align-middle">
        <Badge tone={STATUS_TONE[apiKey.status]} dot>
          {t(`settings.apiKey.status.${apiKey.status}`)}
        </Badge>
      </TableCell>

      <TableCell className="align-middle">
        {/* The type is an inference; the tooltip lists what the key can use right now. */}
        <Tooltip>
          <TooltipTrigger asChild>
            <span data-testid="api-key-permission" className="inline-flex">
              <Badge variant="outline">{t(PERMISSION_LABEL[apiKey.permissionType])}</Badge>
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-80 font-mono">
            {scopes.length > 0 ? scopes.join(', ') : t('settings.apiKey.noPermissions')}
          </TooltipContent>
        </Tooltip>
      </TableCell>

      <TableCell className="align-middle">
        <span className="flex items-center gap-1.5 text-sm">
          <Avatar className="size-5">
            {apiKey.owner.image && <AvatarImage src={apiKey.owner.image} alt="" />}
            <AvatarFallback className="text-[9px]">
              {apiKey.owner.name.slice(0, 1).toUpperCase()}
            </AvatarFallback>
          </Avatar>
          {apiKey.owner.name}
        </span>
      </TableCell>

      <TableCell className="align-middle text-sm whitespace-nowrap text-muted-foreground">
        {formatDate(apiKey.createdAt, 'PP')}
      </TableCell>
      <TableCell className="align-middle text-sm whitespace-nowrap text-muted-foreground">
        {apiKey.expiresAt === null
          ? t('settings.apiKey.neverExpires')
          : formatDate(apiKey.expiresAt, 'PP')}
      </TableCell>
      <TableCell className="align-middle text-sm whitespace-nowrap text-muted-foreground">
        {apiKey.lastUsedAt
          ? t('settings.apiKey.lastUsed', { time: fromNow(apiKey.lastUsedAt) })
          : t('settings.apiKey.neverUsed')}
      </TableCell>

      <TableCell className="text-right align-middle">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={t('settings.apiKey.actions.label')}
              disabled={isPending}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canEdit && (
              <DropdownMenuItem onSelect={() => setEditing(true)}>
                <Pencil className="size-4" />
                {t('common.edit')}
              </DropdownMenuItem>
            )}
            {canToggle && (
              <DropdownMenuItem onSelect={onToggle}>
                {apiKey.status === 'disabled' ? (
                  <Power className="size-4" />
                ) : (
                  <PowerOff className="size-4" />
                )}
                {apiKey.status === 'disabled'
                  ? t('settings.apiKey.actions.enable')
                  : t('settings.apiKey.actions.disable')}
              </DropdownMenuItem>
            )}
            {(canEdit || canToggle) && <DropdownMenuSeparator />}
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onSelect={() => setDeleting(true)}
            >
              <Trash2 className="size-4" />
              {t('common.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Opened from the menu item, so the dialog is controlled instead of wrapping a trigger */}
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={t('settings.apiKey.delete.title')}
          description={t('settings.apiKey.delete.description', { name: apiKey.name })}
          confirmText={t('settings.apiKey.delete.confirm')}
          onConfirm={onDelete}
          disabled={isPending}
        />
        {editing && <ApiKeySheet editing={apiKey} onOpenChange={setEditing} />}
      </TableCell>
    </TableRow>
  );
}
