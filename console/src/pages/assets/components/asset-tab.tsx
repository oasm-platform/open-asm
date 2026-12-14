import { DataTable } from '@/components/ui/data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetAssetsInWorkspace } from '@/services/apis/gen/queries';
import { assetListStatus } from '../asset-query-params';
import { useAsset } from '../context/asset-context';
import { AssetResults } from './asset-results';
import { useScreenshotQueryOptions } from '@/hooks/use-screenshot-query-options';
import { assetColumns } from './asset-column';
import { useNavigate } from '@tanstack/react-router';

export default function AssetTab() {
  const t = useT();
  const navigate = useNavigate();

  const {
    tableHandlers: { setPage, setPageSize, setParams },
    tableParams: { page, pageSize, sortBy, sortOrder },
    queryParams,
    queryOptions,
    filterState,
  } = useAsset();

  const screenshotOptions = useScreenshotQueryOptions();

  const { data, isLoading: queryLoading, isError, refetch } = useAssetsControllerGetAssetsInWorkspace(
    queryParams,
    {
      query: {
        ...queryOptions.query,
        ...screenshotOptions,
        queryKey: ['assets', ...queryOptions.query.queryKey],
      },
    },
  );

  const assets = data?.data ?? [];
  const total = data?.total ?? 0;

  const { isLoading, failed } = assetListStatus(
    { data, isLoading: queryLoading, isError },
    { enabled: queryOptions.query.enabled, invalid: filterState.invalid },
  );

  if (failed)
    return (
      <DataTableError message={t('assets.errors.assets')} onRetry={refetch} />
    );

  return (
    <TabsContent value="service" className="[&_div.my-4:first-child]:mt-0">
      <AssetResults total={total} isLoading={isLoading}>
        <DataTable
          data={assets}
          columns={assetColumns}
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
          onRowClick={(row) => {
            navigate({ to: `/assets/services/${row.id}` });
          }}
        />
      </AssetResults>
    </TabsContent>
  );
}
