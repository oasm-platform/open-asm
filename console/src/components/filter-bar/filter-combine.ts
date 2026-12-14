// Combines the filter of the `q` query with an "advanced" tree that `q` cannot express (OR logic), see use-filter-state.
import { FILTER_LIMITS, countConditions, isGroup, type Filter, type FilterCondition, type FilterGroup } from '../filter-builder/filter-model';
import { totalHeavyWeight, type FieldConfig } from './field-registry';
import type { ParseOptions } from './query-language';

export interface CombinedFilter {
  filter: Filter | undefined;
  /** True when the product needs more conditions than the API accepts; `filter` is then undefined. */
  overflow: boolean;
  /** True when the product holds more expensive conditions than the API accepts; `filter` is then undefined. */
  tooHeavy: boolean;
}

const hasItems = (f: Filter | undefined): f is Filter => f !== undefined && f.items.length > 0;
const andGroup = (conditions: FilterCondition[]): FilterGroup => ({ logic: 'and', conditions });

/**
 * advanced AND query. `query` is the AND of plain conditions that parseQuery produces. An OR tree is distributed
 * over it ((a OR b) AND c = (a AND c) OR (b AND c)) because a filter group can only hold conditions.
 * `fields` tells which conditions are expensive and how much they weigh (heavyWeight): the cap applies to the product,
 * so a distributed condition counts once per branch. `options` is what the request adds to the caps next to the tree: the
 * free text (counted once; `textActive` says the query holds text) and the page's context conditions (always).
 * A `query` alone was capped by parseQuery already.
 */
export function combineFilters(
  advanced: Filter | undefined,
  query: Filter | undefined,
  fields: readonly FieldConfig[],
  options: ParseOptions = {},
  textActive = false,
): CombinedFilter {
  const context = options.contextConditions ?? 0;
  const extra = textActive
    ? { heavy: options.textHeavy ?? 0, conditions: context + (options.textConditions ?? 0) }
    : { heavy: 0, conditions: context };
  if (!hasItems(advanced)) return { filter: hasItems(query) ? query : undefined, overflow: false, tooHeavy: false };
  if (!hasItems(query)) return finish(advanced, fields, extra);
  const conditions = query.items.filter((item): item is FilterCondition => !isGroup(item));

  // A single item makes the root logic irrelevant: AND it is.
  if (advanced.logic === 'and' || advanced.items.length === 1) {
    return finish({ logic: 'and', items: [...advanced.items, ...conditions] }, fields, extra);
  }
  const items = advanced.items.flatMap((item): FilterGroup[] => {
    if (!isGroup(item)) return [andGroup([item, ...conditions])];
    if (item.logic === 'and') return [andGroup([...item.conditions, ...conditions])];
    return item.conditions.map((c) => andGroup([c, ...conditions]));
  });
  return finish({ logic: 'or', items }, fields, extra);
}

/** `extra`: what the free text of the request adds to the caps, outside the tree. */
function finish(filter: Filter, fields: readonly FieldConfig[], extra: { heavy: number; conditions: number }): CombinedFilter {
  if (extra.conditions + countConditions(filter) > FILTER_LIMITS.conditions) return { filter: undefined, overflow: true, tooHeavy: false };
  const conditions = filter.items.flatMap((item) => (isGroup(item) ? item.conditions : [item]));
  if (extra.heavy + totalHeavyWeight(conditions, fields) > FILTER_LIMITS.heavy) return { filter: undefined, overflow: false, tooHeavy: true };
  return { filter, overflow: false, tooHeavy: false };
}
