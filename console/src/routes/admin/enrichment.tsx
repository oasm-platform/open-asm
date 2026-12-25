import { createFileRoute } from '@tanstack/react-router';
import Enrichment from '@/modules/admin/pages/enrichment';

export const Route = createFileRoute('/admin/enrichment')({
  component: Enrichment,
});
