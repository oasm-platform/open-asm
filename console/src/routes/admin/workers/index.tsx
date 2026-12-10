import { createFileRoute } from '@tanstack/react-router';
import Workers from '@/modules/admin/pages/workers';

export const Route = createFileRoute('/admin/workers/')({
  component: Workers,
});
