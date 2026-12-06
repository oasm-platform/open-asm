import { Ban } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useWorkspaceBan } from '@/hooks/use-workspace-ban';
import { formatDate, fromNow } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';

/**
 * Shown on every page of a banned workspace, and cannot be dismissed: the
 * members need to know why nothing runs. Renders nothing otherwise.
 */
export function WorkspaceBanBanner() {
  const t = useT();
  const { isBanned, reason, expiresAt, workspaceId } = useWorkspaceBan();
  if (!isBanned) return null;

  return (
    <div className="px-4 pt-4 md:px-6 md:pt-6">
      <Alert variant="destructive" data-testid="workspace-ban-banner">
        <Ban />
        <AlertTitle>{t('shell.workspace.banned.title')}</AlertTitle>
        <AlertDescription>
          {reason && <p>{t('shell.workspace.banned.reason', { reason })}</p>}
          <p>
            {expiresAt
              ? t('shell.workspace.banned.ends', {
                  date: formatDate(expiresAt, 'PPp'),
                  distance: fromNow(expiresAt),
                })
              : t('shell.workspace.banned.noEnd')}
          </p>
          <p>{t('shell.workspace.banned.effect')}</p>
          <p>{t('shell.workspace.banned.contact')}</p>
          {workspaceId && (
            <p className="text-xs opacity-80">
              {t('shell.workspace.banned.reference', { id: workspaceId })}
            </p>
          )}
        </AlertDescription>
      </Alert>
    </div>
  );
}
