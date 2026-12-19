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
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/lib/i18n-dictionary';
import {
  getRootControllerGetMetadataQueryKey,
  getSsoProvidersControllerListQueryKey,
  useSsoProvidersControllerList,
  useSsoProvidersControllerRemove,
  useSsoProvidersControllerUpdate,
  type SsoProviderResponseDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/utils/sso';
import { SSO_PRESETS, SsoProviderDialog } from './sso-provider-dialog';

/**
 * Single sign-on providers (`/admin/sso-providers`). Each enabled provider
 * gets a button on the sign-in page.
 */
export default function SsoProvidersSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const { data: providers, isLoading } = useSsoProvidersControllerList();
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
      <CardContent className="space-y-3">
        {isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : !providers?.length ? (
          <p className="text-sm text-muted-foreground">{t('admin.sso.empty')}</p>
        ) : (
          providers.map((provider) => (
            <div
              key={provider.id}
              className="flex items-center justify-between gap-4 rounded-lg border p-3"
            >
              <div className="flex min-w-0 items-center gap-3">
                <KeyRound className="size-5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{provider.name}</span>
                    <Badge variant="outline">{SSO_PRESETS[provider.type].label}</Badge>
                    {provider.roleSync && (
                      <Badge variant="secondary">{t('admin.sso.badge.roleSync')}</Badge>
                    )}
                  </div>
                  <p className="truncate font-mono text-xs text-muted-foreground">
                    {provider.providerId}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Switch
                  aria-label={t('admin.sso.field.enabled')}
                  checked={provider.enabled}
                  disabled={toggle.isPending}
                  onCheckedChange={(enabled) =>
                    toggle.mutate({ id: provider.id, data: { enabled } })
                  }
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('common.edit')}
                  onClick={() => setDialog({ open: true, provider })}
                >
                  <Pencil />
                </Button>
                <ConfirmDialog
                  title={t('admin.sso.deleteTitle', { name: provider.name })}
                  description={t('admin.sso.deleteDescription')}
                  confirmText={t('common.delete')}
                  onConfirm={() => remove.mutate({ id: provider.id })}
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
            </div>
          ))
        )}
      </CardContent>
      <SsoProviderDialog
        open={dialog.open}
        provider={dialog.provider}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
      />
    </Card>
  );
}
