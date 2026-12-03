import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetHostAssets } from '@/services/apis/gen/queries';
import { useAsset } from '../context/asset-context';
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
  } = useAsset();

  const { data, isLoading, refetch } = useAssetsControllerGetHostAssets(queryParams, {
    query: {
      ...queryOptions.query,
      queryKey: ['hosts', ...queryOptions.query.queryKey],
    },
  });

  // A search, filter or date range narrows the inventory; the unfiltered total
  // then tells the user how much of it they are looking at.
  const isNarrowed = Boolean(
    queryParams.value || queryParams.filter || queryParams.startDate || queryParams.endDate,
  );
  const { data: inventory } = useAssetsControllerGetHostAssets(
    { targetIds: queryParams.targetIds, page: 1, limit: 1 },
    {
      query: {
        enabled: isNarrowed,
        refetchInterval: queryOptions.query.refetchInterval,
        queryKey: ['hosts', 'inventory', targetId],
      },
    },
  );

  const hostAssets = data?.data ?? [];
  const total = data?.total ?? 0;

  if (!data && !isLoading)
    return <DataTableError message={t('assets.errors.host')} onRetry={refetch} />;

  return (
    <>
      <TabsContent value="host">
        {isNarrowed && data && inventory && (
          <p className="mb-2 text-sm text-muted-foreground">
            {t('assets.hosts.matchingOfTotal', { matching: total, count: Number(inventory.total) })}
          </p>
        )}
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
              <AssetTable
                filter={{
                  hosts: [row.host],
                  targetIds: targetId ? [targetId] : undefined,
                }}
              />
            )
          }
        />
      </TabsContent>
    </>
  );
}