import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetStatusCodeAssets } from '@/services/apis/gen/queries';
import { assetListStatus } from '../asset-query-params';
import { useAsset } from '../context/asset-context';
import { AssetResults } from './asset-results';
import { AssetTable } from './asset-table';
import { statusCodeAssetsColumn } from './status-code-assets-column';

export default function StatusCodeAssetsTab() {
  const t = useT();
  const {
    tableHandlers: { setPage, setPageSize, setParams },
    tableParams: { page, pageSize, sortBy, sortOrder },
    queryParams,
    queryOptions,
    filterState,
  } = useAsset();

  const { data, isLoading: queryLoading, isError, refetch } = useAssetsControllerGetStatusCodeAssets(
    queryParams,
    {
      query: {
        ...queryOptions.query,
        queryKey: ['statusCode', ...queryOptions.query.queryKey],
      },
    },
  );

  const statusCodeAssets = data?.data ?? [];
  const total = data?.total ?? 0;

  const { isLoading, failed } = assetListStatus(
    { data, isLoading: queryLoading, isError },
    { enabled: queryOptions.query.enabled, invalid: filterState.invalid },
  );

  if (failed)
    return <DataTableError message={t('assets.errors.statusCode')} onRetry={refetch} />;

  return (
    <>
      <TabsContent value="status-code">
        <AssetResults total={total} isLoading={isLoading}>
          <CollapsibleDataTable
            data={statusCodeAssets}
            columns={statusCodeAssetsColumn}
            isLoading={isLoading}
            page={page}
            pageSize={pageSize}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
            onSortChange={(col, order) => {
              setParams({ sortBy: col, sortOrder: order });
            }}
            totalItems={total}
            collapsibleElement={(row) => (
              <AssetTable term={{ field: 'statusCode', value: String(row.statusCode) }} />
            )}
          />
        </AssetResults>
      </TabsContent>
    </>
  );
}
