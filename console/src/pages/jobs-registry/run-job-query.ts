import { encodeFilter, type Filter, type FilterCondition } from '@/components/filter-builder/filter-model';

/** Jobs per request on a run's page; the API caps a page at 100. */
export const RUN_JOBS_PAGE_SIZE = 50;

const isCondition = (item: Filter['items'][number]): item is FilterCondition => !('conditions' in item);

/**
 * The `filter` param of the run's job list. Free text of the filter bar has no endpoint of its own: it matches the
 * job's host (`host contains`), the value every row shows as its title. It is ANDed with the query; an OR tree of
 * the advanced dialog is wrapped as one group when it holds conditions only, otherwise the text is left out rather
 * than changing what the tree means.
 */
export function runJobsFilterParam(filter: Filter | undefined, text: string): string | undefined {
  const needle = text.trim();
  if (!needle) return encodeFilter(filter);
  const textCondition: FilterCondition = { field: 'host', op: 'contains', value: needle };
  if (!filter) return encodeFilter({ logic: 'and', items: [textCondition] });
  if (filter.logic === 'and') return encodeFilter({ logic: 'and', items: [...filter.items, textCondition] });
  if (filter.items.every(isCondition)) {
    return encodeFilter({ logic: 'and', items: [{ logic: 'or', conditions: filter.items }, textCondition] });
  }
  return encodeFilter(filter);
}
