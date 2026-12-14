import { createFileRoute, stripSearchParams } from '@tanstack/react-router';
import { z } from 'zod';
import { queryParam, tableSearch, whereParam } from '@/lib/table-search';
import DetailTarget from '@/pages/targets/detail-target';
import { VulnerabilityDiscoveredBy } from '@/services/apis/gen/queries';

const legacyParam = z
  .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
  .optional(); // the router JSON-parses `?ports=443` into a number

const table = tableSearch();

const targetDetailSearchSchema = z.object({
  animation: z.string().optional(),
  tab: z.string().optional(),
  ...table.shape,
  // No route default for `q`: the Vulnerabilities tab defaults it to `status:open` itself, the other tabs to nothing,
  // and `?q=` (every status) has to survive stripSearchParams, which would drop it as equal to a default of ''.
  q: queryParam,
  where: whereParam,
  // Certificate expiry window of the assets TLS tab (`YYYY-MM-DD`), set by the dashboard's TLS card.
  expiresFrom: z.string().optional(),
  expiresTo: z.string().optional(),
  status: z.string().optional(),
  severity: z.string().optional(),
  tags: z.string().optional(),
  createdFrom: z.string().optional(),
  createdTo: z.string().optional(),
  targetId: z.string().optional(),
  // Filters of the Vulnerabilities tab (stat cards, source picker).
  overdue: z.boolean().optional().catch(undefined),
  discoveredBy: z
    .enum(Object.values(VulnerabilityDiscoveredBy) as [string, ...string[]])
    .optional()
    .catch(undefined),
  ipAddresses: legacyParam,
  ports: legacyParam,
  urls: legacyParam,
  techs: legacyParam,
  hosts: legacyParam,
  statusCodes: legacyParam,
  tlsHosts: legacyParam,
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  // Notification links; migrated into the filter tree on load.
  isNew: z.union([z.boolean(), z.string()]).optional(),
});

export const Route = createFileRoute('/_authed/targets/$id/$tab')({
  validateSearch: targetDetailSearchSchema,
  search: { middlewares: [stripSearchParams({ ...table.defaults, q: undefined })] },
  component: () => (
      <DetailTarget />
  ),
});
