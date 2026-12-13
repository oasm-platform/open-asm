import { DataTable } from '@/components/ui/data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { useScreenshotQueryOptions } from '@/hooks/use-screenshot-query-options';
import { useAssetsControllerGetAssetsInWorkspace } from '@/services/apis/gen/queries';
import { useState } from 'react';
import { TOO_MANY_HEAVY_MESSAGE } from '@/components/filter-bar/query-language';
import { FILTER_LIMITS } from '@/components/filter-builder/filter-model';
import { useAsset } from '../context/asset-context';
import { drillDownParams, type DrillDownTerm } from '../drill-down';
import { assetColumns } from './asset-column';
import AssetDetailSheet from './asset-detail-sheet';

/**
 * The services behind one row of a grouped tab. The row is ANDed into the page's own filter (and the free text is
 * carried), so the list agrees with the count of the row it opens under; see drillDownParams.
 */
export function AssetTable({ term }: { term: DrillDownTerm | undefined }) {
  const t = useT();
  const { filterState, fields, targetId } = useAsset();
  const [isOpen, setIsOpen] = useState(false);
  const [rowID, setRowID] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(5);

  const screenshotOptions = useScreenshotQueryOptions();
  // A row without a value (a TLS row with no host) has nothing to narrow by: it lists the page's own result.
  const request = drillDownParams(filterState, fields, term, targetId);
  const params = { page, limit: pageSize, ...request.params };
  const { data, isLoading, isError, refetch } = useAssetsControllerGetAssetsInWorkspace(params, {
    query: {
      queryKey: ['sub-assets-filter', params],
      enabled: !request.blocked,
      ...screenshotOptions,
    },
  });

  const assets = data?.data ?? [];
  const total = data?.total ?? 0;

  if (request.blocked)
    return (
      <p className="px-4 py-3 text-sm text-muted-foreground">
        {request.blocked === 'too-heavy' ? TOO_MANY_HEAVY_MESSAGE : t('components.filterBar.advancedTooMany', { max: FILTER_LIMITS.conditions })}
      </p>
    );
  // A rejected request (a 400 from the caps) lands here too: the retry button is all there is to offer.
  if (isError && !data) return <DataTableError message={t('assets.errors.assets')} onRetry={refetch} />;
  return (
    <>
      <DataTable
        data={assets}
        columns={assetColumns}
        isLoading={isLoading}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        totalItems={total}
        isShowBorder={false}
        onRowClick={(row) => {
          setRowID(row.id);
          setIsOpen(true);
        }}
      />
      <AssetDetailSheet open={isOpen} setOpen={setIsOpen} id={rowID} />
    </>
  );
}
