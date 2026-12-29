import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import HostHistory from '@/pages/assets/host-history';
import { AssetHistoryCategory } from '@/services/apis/gen/queries';

// Opened from the Hosts tab, which knows the name of the host (`host` is only the page title).
// `category` and `info` are the filter and the switch of the timeline.
const hostHistorySearchSchema = z.object({
  host: z.string().max(2048).optional().catch(undefined),
  category: z.nativeEnum(AssetHistoryCategory).optional().catch(undefined),
  info: z.boolean().optional().catch(undefined),
});

export const Route = createFileRoute('/_authed/assets/hosts/$id')({
  validateSearch: hostHistorySearchSchema,
  component: () => <HostHistory />,
});
