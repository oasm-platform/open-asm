import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import HostHistory from '@/pages/assets/host-history';

// Opened from the Hosts tab, which knows the name of the host (`host` is only the page title).
const hostHistorySearchSchema = z.object({
  host: z.string().max(2048).optional().catch(undefined),
});

export const Route = createFileRoute('/_authed/assets/hosts/$id')({
  validateSearch: hostHistorySearchSchema,
  component: () => <HostHistory />,
});
