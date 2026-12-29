import { createFileRoute } from '@tanstack/react-router';
import EmailTemplates from '@/modules/admin/pages/email-templates';

export const Route = createFileRoute('/admin/email-templates')({
  component: EmailTemplates,
});
