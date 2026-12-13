import { FilterEmptyState, ResultStatus } from '@/components/filter-bar';
import { EmptyState } from '@/components/common/states/empty-state';
import { useT } from '@/lib/i18n-dictionary';
import type { ReactNode } from 'react';
import { useAsset } from '../context/asset-context';

/**
 * Wraps the table of an asset tab with what every filtered list needs: the screen-reader result count, a
 * "fix the query" state while the committed query does not parse, and the filter empty state (with the active
 * filters as removable chips) instead of an empty table when filters or text produced no rows.
 */
export function AssetResults({ total, isLoading, children }: { total: number | string | undefined; isLoading: boolean; children: ReactNode }) {
  const t = useT();
  const { filterState } = useAsset();
  const count = isLoading || total === undefined ? undefined : Number(total);

  if (filterState.invalid) {
    return <EmptyState title={t('components.filterBar.errors.title')} description={filterState.q} />;
  }

  return (
    <>
      {count === 0 && filterState.hasFilters ? <FilterEmptyState state={filterState} /> : children}
      <ResultStatus count={count} />
    </>
  );
}
