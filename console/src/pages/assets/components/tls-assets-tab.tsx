import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetTlsAssets } from '@/services/apis/gen/queries';
import { assetListStatus } from '../asset-query-params';
import { useAsset } from '../context/asset-context';
import { AssetResults } from './asset-results';
import { AssetTable } from './asset-table';
import { tlsAssetsColumn } from './tls-assets-column';

export default function TlsAssetsTab() {
  const t = useT();
  const {
    tableHandlers: { setPage, setPageSize, setParams },
    tableParams: { page, pageSize, sortBy, sortOrder },
    queryParams,
    queryOptions,
    filterState,
    tlsExpiry,
  } = useAsset();

  const { data, isLoading: queryLoading, isError, refetch } = useAssetsControllerGetTlsAssets(
    {
      page: queryParams.page,
      limit: queryParams.limit,
      sortBy: queryParams.sortBy,
      sortOrder: queryParams.sortOrder,
      search: queryParams.value,
      filter: queryParams.filter,
      targetIds: queryParams.targetIds,
      // The certificate expiry window of a dashboard link (not a created range, see legacy-filter.ts).
      startDate: tlsExpiry?.startDate,
      endDate: tlsExpiry?.endDate,
    },
    {
      query: {
        ...queryOptions.query,
        queryKey: ['tlsAssets', ...queryOptions.query.queryKey],
      },
    },
  );

  const tlsAssets = data?.data ?? [];
  const total = data?.total ?? 0;

  const { isLoading, failed } = assetListStatus(
    { data, isLoading: queryLoading, isError },
    { enabled: queryOptions.query.enabled, invalid: filterState.invalid },
  );

  if (failed)
    return <DataTableError message={t('assets.errors.tls')} onRetry={refetch} />;

  return (
    <>
      <TabsContent value="tls">
        <AssetResults total={total} isLoading={isLoading}>
          <CollapsibleDataTable
            data={tlsAssets}
            columns={tlsAssetsColumn}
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
              <AssetTable term={row.host ? { field: 'tlsHost', value: row.host } : undefined} />
            )}
          />
        </AssetResults>
      </TabsContent>
    </>
  );
}
