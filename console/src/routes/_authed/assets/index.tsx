import { createFileRoute, stripSearchParams } from '@tanstack/react-router';
import { z } from 'zod';
import { tableSearch, whereParam } from '@/lib/table-search';
import Assets from '@/pages/assets/assets';

const legacyParam = z
  .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
  .optional(); // the router JSON-parses `?ports=443` into a number

const table = tableSearch({ sortBy: 'value', sortOrder: 'ASC' }, { tab: 'service' });

const assetsSearchSchema = z.object({
  tab: z.string().default('service'),
  // page, pageSize, sortBy, sortOrder and the GitHub-style `q`; `filter` (old free text) only so old links parse.
  ...table.shape,
  // Filter tree that `q` cannot express (OR logic); old links carry the whole filter here.
  where: whereParam,
  // Certificate expiry window of the TLS tab (`YYYY-MM-DD`), set by the dashboard's TLS card.
  expiresFrom: z.string().optional(),
  expiresTo: z.string().optional(),
  // Old links. useFilterState moves them into `q` on load and removes them from the URL (pages/assets/legacy-filter.ts).
  ipAddresses: legacyParam,
  ports: legacyParam,
  urls: legacyParam,
  techs: legacyParam,
  hosts: legacyParam,
  statusCodes: legacyParam,
  tlsHosts: legacyParam,
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  // Notification links.
  isNew: z.union([z.boolean(), z.string()]).optional(),
});

export const Route = createFileRoute('/_authed/assets/')({
  validateSearch: assetsSearchSchema,
  search: { middlewares: [stripSearchParams(table.defaults)] },
  component: () => (
      <Assets />
  ),
});
