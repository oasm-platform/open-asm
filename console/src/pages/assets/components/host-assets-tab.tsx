import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetHostAssets } from '@/services/apis/gen/queries';
import { assetListStatus } from '../asset-query-params';
import { useAsset } from '../context/asset-context';
import { AssetResults } from './asset-results';
import { AssetTable } from './asset-table';
import { hostAssetsColumn } from './host-assets-column';

export default function HostAssetsTab() {
  const t = useT();
  const {
    tableHandlers: { setPage, setPageSize, setParams },
    tableParams: { page, pageSize, sortBy, sortOrder },
    queryParams,
    queryOptions,
    targetId,
    filterState,
  } = useAsset();

  const { data, isLoading: queryLoading, isError, isPlaceholderData, refetch } = useAssetsControllerGetHostAssets(queryParams, {
    query: {
      ...queryOptions.query,
      queryKey: ['hosts', ...queryOptions.query.queryKey],
    },
  });

  // A search or filter (the created range is one) narrows the inventory; the unfiltered total
  // then tells the user how much of it they are looking at.
  const isNarrowed = Boolean(queryParams.value || queryParams.filter);
  const { data: inventory } = useAssetsControllerGetHostAssets(
    { targetIds: queryParams.targetIds, page: 1, limit: 1 },
    {
      query: {
        enabled: isNarrowed && queryOptions.query.enabled,
        refetchInterval: queryOptions.query.refetchInterval,
        queryKey: ['hosts', 'inventory', targetId],
      },
    },
  );

  const showCount = queryOptions.query.enabled && !filterState.invalid && !isPlaceholderData;
  const hostAssets = data?.data ?? [];
  const total = data?.total ?? 0;

  const { isLoading, failed } = assetListStatus(
    { data, isLoading: queryLoading, isError },
    { enabled: queryOptions.query.enabled, invalid: filterState.invalid },
  );

  if (failed)
    return <DataTableError message={t('assets.errors.host')} onRetry={refetch} />;

  return (
    <>
      <TabsContent value="host">
        {/* Only for the answer to the committed query: not while the rows are the previous query's, nor while nothing is asked. */}
        {isNarrowed && showCount && data && inventory && (
          <p className="mb-2 text-sm text-muted-foreground">
            {t('assets.hosts.matchingOfTotal', { matching: total, count: Number(inventory.total) })}
          </p>
        )}
        <AssetResults total={total} isLoading={isLoading}>
          <CollapsibleDataTable
            data={hostAssets}
            columns={hostAssetsColumn}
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
            collapsibleElement={(row) =>
              row.assetCount === 0 ? (
                <p className="px-4 py-3 text-sm text-muted-foreground">
                  {t('assets.hosts.noServices')}
                </p>
              ) : (
                <AssetTable term={{ field: 'host', value: row.host }} />
              )
            }
          />
        </AssetResults>
      </TabsContent>
    </>
  );
}