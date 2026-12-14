// Request parameters of a row's drill-down list (the services of a host, a port, an IP...). The row is one more
// condition of the page's own filter tree, ANDed in on the client, so the sub table counts exactly what the parent
// row promised. Sending the row as a legacy array param next to `filter` would also work, but the server counts those
// against the same caps and a tree already at the cap would answer 400; here the caps are checked before any request.
import type { FilterState } from '@/components/filter-bar';
import { combineFilters } from '@/components/filter-bar/filter-combine';
import type { FieldConfig } from '@/components/filter-bar/field-registry';
import { encodeFilter, type Filter } from '@/components/filter-builder/filter-model';
import type { AssetQueryParams } from './asset-query-params';

/** The fields a row of a grouped tab stands for. */
export type DrillDownField = 'host' | 'port' | 'ip' | 'tech' | 'url' | 'statusCode' | 'tlsHost';

export interface DrillDownTerm {
  field: DrillDownField;
  value: string;
}

export interface DrillDownRequest {
  params: Pick<AssetQueryParams, 'targetIds' | 'value' | 'filter'>;
  /** Why no request is made: the row on top of the query is more than the API accepts. */
  blocked?: 'too-many' | 'too-heavy';
}

/** `term` undefined (a row with no value to narrow by) lists what the page's own query lists. */
export function drillDownParams(
  state: Pick<FilterState, 'filter' | 'text'>,
  fields: readonly FieldConfig[],
  term: DrillDownTerm | undefined,
  targetId: string | undefined,
): DrillDownRequest {
  const row: Filter | undefined = term && { logic: 'and', items: [{ field: term.field, op: 'eq', value: term.value }] };
  const combined = combineFilters(state.filter, row, fields, {}, state.text !== '');
  const params = { targetIds: targetId ? [targetId] : undefined, value: state.text || undefined };
  if (combined.overflow) return { params: { ...params, filter: undefined }, blocked: 'too-many' };
  if (combined.tooHeavy) return { params: { ...params, filter: undefined }, blocked: 'too-heavy' };
  return { params: { ...params, filter: encodeFilter(combined.filter) } };
}
