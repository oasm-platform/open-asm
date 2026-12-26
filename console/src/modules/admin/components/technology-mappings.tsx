import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DataTable } from '@/components/ui/data-table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useServerDataTable } from '@/hooks/useServerDataTable';
import { useT } from '@/lib/i18n-dictionary';
import {
  getAdminTechnologyMappingsControllerListQueryKey,
  TechnologyCpeMappingOrigin,
  useAdminTechnologyMappingsControllerCreate,
  useAdminTechnologyMappingsControllerDelete,
  useAdminTechnologyMappingsControllerList,
  useAdminTechnologyMappingsControllerUpdate,
  type TechnologyCpeMappingDto,
} from '@/services/apis/gen/queries';
import { apiErrorMessage } from '@/utils/sso';
import { useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

function AddMappingDialog({ onAdded }: { onAdded: () => Promise<unknown> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [technology, setTechnology] = useState('');
  const [cpe, setCpe] = useState('');
  const create = useAdminTechnologyMappingsControllerCreate({
    mutation: {
      onSuccess: () => {
        toast.success(t('admin.cve.mapping.added'));
        setOpen(false);
        setTechnology('');
        setCpe('');
        return onAdded();
      },
      onError: (error) =>
        toast.error(apiErrorMessage(error, t('admin.cve.saveFailed'))),
    },
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>
          <Plus className="size-4" />
          {t('admin.cve.mapping.add')}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate({
              data: { technology: technology.trim(), cpe: cpe.trim() },
            });
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('admin.cve.mapping.add')}</DialogTitle>
            <DialogDescription>
              {t('admin.cve.mapping.addHint')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="mapping-technology">
              {t('admin.cve.mapping.technology')}
            </Label>
            <Input
              id="mapping-technology"
              value={technology}
              maxLength={128}
              placeholder="Apache HTTP Server"
              onChange={(event) => setTechnology(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="mapping-cpe">CPE 2.3</Label>
            <Input
              id="mapping-cpe"
              value={cpe}
              maxLength={512}
              className="font-mono text-xs"
              placeholder="cpe:2.3:a:apache:http_server:*:*:*:*:*:*:*:*"
              onChange={(event) => setCpe(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="submit"
              disabled={!technology.trim() || !cpe.trim() || create.isPending}
            >
              {create.isPending && <Loader2 className="size-4 animate-spin" />}
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Which CPE product each detected technology is; decides whose CVEs its versions are compared with. */
export function TechnologyMappings() {
  const t = useT();
  const queryClient = useQueryClient();
  const {
    tableParams: { page, pageSize, filter },
    tableHandlers: { setPage, setPageSize, setFilter },
  } = useServerDataTable();
  const { data, isLoading, isError } = useAdminTechnologyMappingsControllerList(
    {
      page,
      limit: pageSize,
      search: filter,
    },
  );
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: getAdminTechnologyMappingsControllerListQueryKey(),
    });
  const onError = (error: unknown) =>
    toast.error(apiErrorMessage(error, t('admin.cve.saveFailed')));
  const { mutate: update, isPending: updating } =
    useAdminTechnologyMappingsControllerUpdate({
      mutation: { onSuccess: refresh, onError },
    });
  const { mutate: remove } = useAdminTechnologyMappingsControllerDelete({
    mutation: {
      onSuccess: () => {
        // The page has no rows left
        if (page > 1 && data?.data.length === 1) setPage(page - 1);
        return refresh();
      },
      onError,
    },
  });

  const columns = useMemo<ColumnDef<TechnologyCpeMappingDto>[]>(
    () => [
      {
        accessorKey: 'technologyKey',
        header: t('admin.cve.mapping.technology'),
        enableSorting: false,
        cell: ({ row }) => (
          <span className="flex items-center gap-2">
            {row.original.technologyKey}
            {row.original.origin === TechnologyCpeMappingOrigin.admin && (
              <Badge variant="secondary">{t('admin.cve.mapping.custom')}</Badge>
            )}
          </span>
        ),
      },
      {
        id: 'product',
        header: t('admin.cve.mapping.product'),
        enableSorting: false,
        cell: ({ row: { original } }) => (
          <span className="font-mono text-xs">
            {original.vendor}:{original.product}
            {original.targetSw !== '*' && ` (${original.targetSw})`}
          </span>
        ),
      },
      {
        id: 'enabled',
        header: t('admin.cve.mapping.enabled'),
        enableSorting: false,
        cell: ({ row: { original } }) => (
          <Switch
            checked={original.enabled}
            disabled={updating}
            aria-label={t('admin.cve.mapping.toggle', {
              technology: original.technologyKey,
            })}
            onCheckedChange={(enabled) =>
              update({ id: original.id, data: { enabled } })
            }
          />
        ),
      },
      {
        id: 'actions',
        header: '',
        enableSorting: false,
        cell: ({ row: { original } }) =>
          original.origin === TechnologyCpeMappingOrigin.admin && (
            <ConfirmDialog
              title={t('admin.cve.mapping.deleteTitle')}
              description={t('admin.cve.mapping.deleteHint')}
              onConfirm={() => remove({ id: original.id })}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('admin.cve.mapping.delete', {
                    technology: original.technologyKey,
                  })}
                >
                  <Trash2 className="size-4" />
                </Button>
              }
            />
          ),
      },
    ],
    [t, update, updating, remove],
  );

  return (
    <div className="flex flex-col gap-3">
      <p className="max-w-prose text-sm text-muted-foreground">
        {t('admin.cve.mapping.hint')}
      </p>
      <DataTable
        data={data?.data ?? []}
        columns={columns}
        isLoading={isLoading}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        toolbarComponents={[<AddMappingDialog key="add" onAdded={refresh} />]}
        error={isError ? t('admin.cve.loadFailed') : undefined}
        emptyMessage={t('admin.cve.mapping.empty')}
        filterColumnKey="value"
        filterValue={filter}
        onFilterChange={setFilter}
        totalItems={data?.total}
      />
    </div>
  );
}
