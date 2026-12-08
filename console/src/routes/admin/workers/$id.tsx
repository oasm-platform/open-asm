import { createFileRoute } from '@tanstack/react-router';
import AdminWorkerDetail from '@/modules/admin/pages/worker-detail';

export const Route = createFileRoute('/admin/workers/$id')({
  component: AdminWorkerDetail,
});
