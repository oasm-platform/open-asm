// Request parameters of the assets lists, built from the filter state. Pure, so the shape is tested without React.
//
// The `q` bar becomes two things: `filter` (the JSON filter tree) and `value` (the free text, which every list
// still matches with its own ILIKE semantics). The target a list is scoped to is a request param, never a q term.
import type { FilterState } from '@/components/filter-bar';

export type SortOrder = 'ASC' | 'DESC';

export interface AssetQueryParams {
  targetIds?: string[];
  value?: string;
  limit: number;
  filter?: string;
  page: number;
  sortBy: string;
  sortOrder: SortOrder;
}

export interface AssetTableParams {
  page: number;
  pageSize: number;
  sortBy: string;
  sortOrder: SortOrder;
}

export type AssetQueryKey = Array<string | number | undefined | null>;

export function buildAssetQueryParams(
  targetId: string | undefined,
  state: Pick<FilterState, 'apiFilter' | 'text'>,
  table: AssetTableParams,
): AssetQueryParams {
  return {
    targetIds: targetId ? [targetId] : undefined,
    value: state.text || undefined,
    limit: table.pageSize,
    filter: state.apiFilter,
    page: table.page,
    sortBy: table.sortBy,
    sortOrder: table.sortOrder,
  };
}

/** Query key parts shared by every list: scope, paging, sorting and the committed filter (tree and text). */
export function buildAssetQueryKey(
  targetId: string | undefined,
  state: Pick<FilterState, 'apiFilter' | 'text'>,
  table: AssetTableParams,
  tlsExpiry?: { startDate?: string; endDate?: string },
): AssetQueryKey {
  return [
    targetId,
    table.page,
    state.text,
    table.pageSize,
    table.sortBy,
    table.sortOrder,
    state.apiFilter,
    tlsExpiry?.startDate,
    tlsExpiry?.endDate,
  ];
}

/**
 * What a list shows while its query is not answering. A disabled query (an old link still being migrated into `q`) has
 * no data and `isLoading` false in TanStack Query v5, so it must read as loading and not as a failure; an invalid
 * query is explained by the page itself. `failed`: the request errored and there is nothing to show instead.
 */
export function assetListStatus(
  query: { data: unknown; isLoading: boolean; isError: boolean },
  state: { enabled: boolean; invalid: boolean },
): { isLoading: boolean; failed: boolean } {
  return {
    isLoading: query.isLoading || (!state.enabled && !state.invalid),
    failed: query.isError && !query.data && !state.invalid,
  };
}

/** Polling pauses while a filter popover is open (a refetch would swap rows under it). */
export const DEFAULT_REFETCH_MS = 30_000;
export function refetchIntervalFor(interacting: boolean, refetchInterval: number | undefined): number | false {
  return interacting ? false : (refetchInterval ?? DEFAULT_REFETCH_MS);
}
