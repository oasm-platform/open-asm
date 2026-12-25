import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useT } from '@/lib/i18n-dictionary';
import {
  getAdminWorkersControllerGetWorkersQueryKey,
  useAdminWorkersControllerRemoveWorker,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';

/**
 * Removes a global worker after a confirmation, which revokes its token and
 * sends its running jobs back to the queue, then returns to the admin list.
 */
export function RemoveGlobalWorkerButton({ workerId }: { workerId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const removeWorker = useAdminWorkersControllerRemoveWorker({
    mutation: {
      onSuccess: () => {
        toast.success(t('admin.workers.remove.success'));
        void queryClient.invalidateQueries({
          queryKey: getAdminWorkersControllerGetWorkersQueryKey(),
        });
        void navigate({ to: '/admin/workers' });
      },
      onError: () => {
        toast.error(t('admin.workers.remove.failed'));
      },
    },
  });

  return (
    <ConfirmDialog
      title={t('admin.workers.remove.title')}
      description={t('admin.workers.remove.description')}
      confirmText={t('admin.workers.remove.confirm')}
      disabled={removeWorker.isPending}
      onConfirm={() => removeWorker.mutate({ id: workerId })}
      trigger={
        <Button
          variant="outline"
          className="text-destructive"
          disabled={removeWorker.isPending}
        >
          <Trash2 className="size-4" />
          {t('admin.workers.remove.action')}
        </Button>
      }
    />
  );
}
