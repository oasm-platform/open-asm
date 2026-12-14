import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { usePermission } from '@/hooks/usePermission';
import { t as translate, useT } from '@/lib/i18n-dictionary';
import {
  getWorkspaceProxiesControllerListQueryKey,
  getWorkspaceProxiesControllerSupportQueryKey,
  useWorkspaceProxiesControllerDisable,
  useWorkspaceProxiesControllerEnable,
  useWorkspaceProxiesControllerList,
  useWorkspaceProxiesControllerRemove,
  useWorkspaceProxiesControllerSupport,
  type WorkspaceProxyResponseDto,
  type WorkspaceProxySupportDto,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { Network, Pencil, Plus, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ProxyFormDialog } from './proxy-form-dialog';
import { ProxyImportDialog } from './proxy-import-dialog';
import { apiMessage, isCleartextProtocol } from './proxy-utils';

// The server caps a workspace at 50 proxies, so one page holds them all.
const LIST_PARAMS = { limit: 50 };
// Workers join and leave, so the eligible-worker count goes stale.
const SUPPORT_OPTIONS = { query: { refetchInterval: 30_000, refetchOnWindowFocus: true } };

export default function ProxiesSettings() {
  const t = useT();
  const queryClient = useQueryClient();
  const { hasPermission } = usePermission();
  const canWrite = hasPermission('proxy.write');
  const [editing, setEditing] = useState<WorkspaceProxyResponseDto | 'new' | null>(null);
  const [importing, setImporting] = useState(false);

  const { data, isLoading, isError } = useWorkspaceProxiesControllerList(LIST_PARAMS);
  const { data: support, isError: supportFailed } =
    useWorkspaceProxiesControllerSupport(SUPPORT_OPTIONS);

  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: getWorkspaceProxiesControllerListQueryKey() }),
      queryClient.invalidateQueries({ queryKey: getWorkspaceProxiesControllerSupportQueryKey() }),
    ]);

  const proxies = data?.data ?? [];

  return (
    <div className="space-y-4">
      {support ? (
        <SupportBanners support={support} />
      ) : (
        supportFailed && (
          <p className="text-sm text-muted-foreground">{t('settings.proxies.supportFailed')}</p>
        )
      )}

      {canWrite && (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => setImporting(true)}>
            <Upload />
            {t('settings.proxies.import.button')}
          </Button>
          <Button onClick={() => setEditing('new')}>
            <Plus />
            {t('settings.proxies.add')}
          </Button>
        </div>
      )}

      {isLoading ? (
        <div data-testid="proxies-skeleton" className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      ) : isError ? (
        <p className="text-sm text-destructive">{t('settings.proxies.loadFailed')}</p>
      ) : proxies.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed p-8 text-center">
          <Network className="size-8 text-muted-foreground" aria-hidden />
          <p className="font-medium">{t('settings.proxies.empty.title')}</p>
          <p className="text-sm text-muted-foreground">{t('settings.proxies.empty.description')}</p>
        </div>
      ) : (
        <ul className="divide-y rounded-lg border">
          {proxies.map((proxy) => (
            <ProxyRow
              key={proxy.id}
              proxy={proxy}
              canWrite={canWrite}
              onEdit={() => setEditing(proxy)}
              onChanged={invalidate}
            />
          ))}
        </ul>
      )}

      {editing && (
        <ProxyFormDialog
          proxy={editing === 'new' ? undefined : editing}
          onOpenChange={(open) => !open && setEditing(null)}
          onSaved={invalidate}
        />
      )}

      {importing && (
        <ProxyImportDialog onOpenChange={setImporting} onImported={invalidate} />
      )}
    </div>
  );
}

function SupportBanners({ support }: { support: WorkspaceProxySupportDto }) {
  const t = useT();
  if (support.enabledCount === 0) return null;
  return (
    <>
      {support.eligibleWorkerCount === 0 && (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertDescription>{t('settings.proxies.noWorker')}</AlertDescription>
        </Alert>
      )}
      <Alert>
        <Network />
        <AlertTitle>{t('settings.proxies.banner.title')}</AlertTitle>
        <AlertDescription>
          {support.unsupportedTools.length > 0 && (
            <p>
              {t('settings.proxies.banner.unsupportedTools', {
                tools: support.unsupportedTools.join(', '),
              })}
            </p>
          )}
          <p>{t('settings.proxies.banner.agentTools')}</p>
        </AlertDescription>
      </Alert>
    </>
  );
}

interface ProxyRowProps {
  proxy: WorkspaceProxyResponseDto;
  canWrite: boolean;
  onEdit: () => void;
  onChanged: () => Promise<unknown>;
}

function ProxyRow({ proxy, canWrite, onEdit, onChanged }: ProxyRowProps) {
  const t = useT();
  const { mutate: enable, isPending: enabling } = useWorkspaceProxiesControllerEnable();
  const { mutate: disable, isPending: disabling } = useWorkspaceProxiesControllerDisable();
  const { mutate: remove, isPending: removing } = useWorkspaceProxiesControllerRemove();

  const toggle = (on: boolean) =>
    (on ? enable : disable)(
      { id: proxy.id },
      {
        onSuccess: () => onChanged(),
        onError: (error) =>
          toast.error(apiMessage(error, translate('settings.proxies.toggleFailed'))),
      },
    );

  const onDelete = () =>
    remove(
      { id: proxy.id },
      {
        onSuccess: () => {
          toast.success(translate('settings.proxies.deleted'));
          return onChanged();
        },
        onError: (error) =>
          toast.error(apiMessage(error, translate('settings.proxies.deleteFailed'))),
      },
    );

  return (
    <li className="flex items-center justify-between gap-4 p-4">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-medium">{proxy.name}</span>
          <Badge variant="outline">{proxy.protocol.toUpperCase()}</Badge>
          {proxy.hasCredentials && (
            <Badge variant="secondary">{t('settings.proxies.hasCredentials')}</Badge>
          )}
          {!canWrite && (
            <Badge variant={proxy.enabled ? 'default' : 'outline'}>
              {t(proxy.enabled ? 'common.enabled' : 'common.disabled')}
            </Badge>
          )}
        </div>
        <p className="truncate font-mono text-sm text-muted-foreground">
          {proxy.host}:{proxy.port}
        </p>
        {proxy.hasCredentials && isCleartextProtocol(proxy.protocol) && (
          <p className="flex items-start gap-2 text-sm text-amber-600 dark:text-amber-500">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            {t('settings.proxies.cleartext')}
          </p>
        )}
      </div>
      {canWrite && (
        <div className="flex shrink-0 items-center gap-1">
          <Switch
            aria-label={t('settings.proxies.toggleLabel', { name: proxy.name })}
            checked={proxy.enabled}
            disabled={enabling || disabling}
            onCheckedChange={toggle}
            className="mr-2"
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('settings.proxies.editLabel', { name: proxy.name })}
            onClick={onEdit}
          >
            <Pencil />
          </Button>
          <ConfirmDialog
            title={t('settings.proxies.delete.title')}
            description={t('settings.proxies.delete.description', { name: proxy.name })}
            confirmText={t('common.delete')}
            disabled={removing}
            onConfirm={onDelete}
            trigger={
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('settings.proxies.deleteLabel', { name: proxy.name })}
              >
                <Trash2 />
              </Button>
            }
          />
        </div>
      )}
    </li>
  );
}
