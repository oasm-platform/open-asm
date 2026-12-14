import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetPortAssets } from '@/services/apis/gen/queries';
import { assetListStatus } from '../asset-query-params';
import { useAsset } from '../context/asset-context';
import { AssetResults } from './asset-results';
import { AssetTable } from './asset-table';
import { portAssetsColumn } from './port-assets-column';

export default function PortAssetsTab() {
  const t = useT();
  const {
    tableHandlers: { setPage, setPageSize, setParams },
    tableParams: { page, pageSize, sortBy, sortOrder },
    queryParams,
    queryOptions,
    filterState,
  } = useAsset();

  const { data, isLoading: queryLoading, isError, refetch } = useAssetsControllerGetPortAssets(queryParams, {
    query: {
      ...queryOptions.query,
      queryKey: ['ports', ...queryOptions.query.queryKey],
    },
  });

  const portAssets = data?.data ?? [];
  const total = data?.total ?? 0;

  const { isLoading, failed } = assetListStatus(
    { data, isLoading: queryLoading, isError },
    { enabled: queryOptions.query.enabled, invalid: filterState.invalid },
  );

  if (failed)
    return <DataTableError message={t('assets.errors.port')} onRetry={refetch} />;

  return (
    <>
      <TabsContent value="port">
        <AssetResults total={total} isLoading={isLoading}>
          <CollapsibleDataTable
            data={portAssets}
            columns={portAssetsColumn}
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
              <AssetTable term={{ field: 'port', value: String(row.port) }} />
            )}
          />
        </AssetResults>
      </TabsContent>
    </>
  );
}
