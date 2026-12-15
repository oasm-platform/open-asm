import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { queryParam, whereParam } from '@/lib/table-search';
import Runs from '@/pages/jobs-registry/runs';

// `q` is the filter bar's query over the run's jobs; `where` the advanced tree it cannot say. Both stay out of the
// URL while empty.
const runSearchSchema = z.object({
  q: queryParam,
  where: whereParam,
});

export const Route = createFileRoute('/_authed/jobs/runs/$id')({
  validateSearch: runSearchSchema,
  component: () => (
      <Runs />
  ),
});
