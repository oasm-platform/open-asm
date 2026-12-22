import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DataTable } from '@/components/ui/data-table';
import { Switch } from '@/components/ui/switch';
import { SsoProviderIcon } from '@/components/common/sso-provider-icon';
import { useT } from '@/lib/i18n-dictionary';
import {
  getRootControllerGetMetadataQueryKey,
  getSsoProvidersControllerListQueryKey,
  useSsoProvidersControllerGetSchemas,
  useSsoProvidersControllerList,
  useSsoProvidersControllerRemove,
  useSsoProvidersControllerUpdate,
  type SsoProviderResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type ColumnDef } from '@tanstack/react-table';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/utils/sso';
import { ssoTypeSchemas } from './sso-form';
import { SsoProviderSheet } from './sso-provider-sheet';
import { ssoTypeTitle } from './sso-schema-i18n';

/**
 * Single sign-on providers (`/admin/sso-providers`). Each enabled provider
 * gets a button on the sign-in page.
 */
export default function SsoProvidersSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const { data: providers, isLoading } = useSsoProvidersControllerList();
  // The type names come from the schemas; until they load the raw type shows
  const { data: schemas } = useSsoProvidersControllerGetSchemas();
  const typeTitles = useMemo(
    () =>
      new Map(
        ssoTypeSchemas(schemas?.schema).map((schema) => [
          schema.$id,
          ssoTypeTitle(t, schema),
        ]),
      ),
    [schemas, t],
  );
  const [dialog, setDialog] = useState<{
    open: boolean;
    provider?: SsoProviderResponseDto;
  }>({ open: false });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: getSsoProvidersControllerListQueryKey(),
      }),
      queryClient.invalidateQueries({
        queryKey: getRootControllerGetMetadataQueryKey(),
      }),
    ]);

  const toggle = useSsoProvidersControllerUpdate({
    mutation: {
      onSuccess: () => refresh(),
      onError: (error) =>
        toast.error(apiErrorMessage(error, t('admin.sso.saveFailed'))),
    },
  });
  const remove = useSsoProvidersControllerRemove({
    mutation: {
      onSuccess: () => {
        toast.success(t('admin.sso.deleted'));
        return refresh();
      },
      onError: (error) =>
        toast.error(apiErrorMessage(error, t('admin.sso.deleteFailed'))),
    },
  });

  const columns = useMemo<ColumnDef<SsoProviderResponseDto>[]>(
    () => [
      {
        id: 'name',
        header: t('admin.sso.column.provider'),
        cell: ({ row }) => {
          const provider = row.original;
          return (
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/30">
                <SsoProviderIcon
                  type={provider.type}
                  logoUrl={provider.logoUrl}
                  className="size-5"
                />
              </div>
              <div className="min-w-0">
                <p className="truncate font-medium">{provider.name}</p>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {provider.providerId}
                </p>
              </div>
            </div>
          );
        },
      },
      {
        id: 'type',
        header: t('admin.sso.column.type'),
        cell: ({ row }) => (
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant="outline">
              {typeTitles.get(row.original.type) ?? row.original.type}
            </Badge>
            {row.original.roleSync && (
              <Badge variant="secondary">{t('admin.sso.badge.roleSync')}</Badge>
            )}
          </div>
        ),
      },
      {
        id: 'enabled',
        header: t('admin.sso.column.enabled'),
        cell: ({ row }) => (
          <Switch
            aria-label={t('admin.sso.schema.field.enabled.title')}
            checked={row.original.enabled}
            disabled={toggle.isPending}
            onCheckedChange={(enabled) =>
              toggle.mutate({
                id: row.original.id,
                data: { config: { enabled } },
              })
            }
          />
        ),
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1">
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('common.edit')}
              onClick={() => setDialog({ open: true, provider: row.original })}
            >
              <Pencil />
            </Button>
            <ConfirmDialog
              title={t('admin.sso.deleteTitle', { name: row.original.name })}
              description={t('admin.sso.deleteDescription')}
              confirmText={t('common.delete')}
              onConfirm={() => remove.mutate({ id: row.original.id })}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('common.delete')}
                >
                  <Trash2 />
                </Button>
              }
            />
          </div>
        ),
      },
    ],
    [t, typeTitles, toggle, remove],
  );

  return (
    <Card className="gap-4">
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1.5">
          <CardTitle>{t('admin.sso.title')}</CardTitle>
          <CardDescription>{t('admin.sso.description')}</CardDescription>
        </div>
        <Button
          variant="outline"
          className="shrink-0 gap-2"
          onClick={() => setDialog({ open: true })}
        >
          <Plus />
          {t('admin.sso.add')}
        </Button>
      </CardHeader>
      <CardContent>
        <DataTable
          data={providers ?? []}
          columns={columns}
          isLoading={isLoading}
          page={1}
          pageSize={Math.max(providers?.length ?? 0, 1)}
          showPagination={false}
          emptyMessage={t('admin.sso.empty')}
        />
      </CardContent>
      <SsoProviderSheet
        open={dialog.open}
        provider={dialog.provider}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
      />
    </Card>
  );
}
