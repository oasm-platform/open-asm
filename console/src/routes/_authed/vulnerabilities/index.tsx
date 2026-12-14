import { createFileRoute, stripSearchParams } from '@tanstack/react-router';
import { z } from 'zod';
import { tableSearch, whereParam } from '@/lib/table-search';
import Vulnerabilities from '@/pages/vulnerabilities/vulnerabilities';
import { DEFAULT_VULNERABILITY_Q } from '@/pages/vulnerabilities/vulnerability-query';
import {
  VulnerabilityDiscoveredBy,
  VulnerabilityStatus,
} from '@/services/apis/gen/queries';

// Most severe first, open findings only, unless the user picks another sort or query (`q` is the filter bar's query).
const table = tableSearch({
  sortBy: 'severity',
  sortOrder: 'DESC',
  q: DEFAULT_VULNERABILITY_Q,
});

const vulnerabilitiesSearchSchema = z.object({
  ...table.shape,
  // Advanced filter tree (OR logic that `q` cannot say). The router parses a hand-typed raw JSON value into an object.
  where: whereParam,
  // Legacy params, parsed only so old links and bookmarks still open: useFilterState rewrites them into `q` and
  // drops them from the URL (see legacyVulnerabilitySearch).
  status: z
    .enum(Object.values(VulnerabilityStatus) as [string, ...string[]])
    .optional()
    .catch(undefined),
  severity: z.string().optional(),
  tags: z.string().optional(),
  createdFrom: z.string().optional(),
  createdTo: z.string().optional(),
  targetId: z.string().optional(),
  overdue: z.boolean().optional().catch(undefined),
  discoveredBy: z
    .enum(Object.values(VulnerabilityDiscoveredBy) as [string, ...string[]])
    .optional()
    .catch(undefined),
});

export const Route = createFileRoute('/_authed/vulnerabilities/')({
  validateSearch: vulnerabilitiesSearchSchema,
  search: { middlewares: [stripSearchParams(table.defaults)] },
  component: () => <Vulnerabilities />,
});
