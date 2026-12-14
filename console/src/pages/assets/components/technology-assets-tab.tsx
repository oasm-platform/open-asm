import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { DataTableError } from '@/components/ui/data-table-error-boundary';
import { useT } from '@/lib/i18n-dictionary';
import { TabsContent } from '@/components/ui/tabs';
import { useAssetsControllerGetTechnologyAssets } from '@/services/apis/gen/queries';
import { assetListStatus } from '../asset-query-params';
import { useAsset } from '../context/asset-context';
import { AssetResults } from './asset-results';
import { AssetTable } from './asset-table';
import { technologyAssetsColumn } from './technology-assets-column';

export default function TechnologyAssetsTab() {
  const t = useT();
  const {
    tableHandlers: { setPage, setPageSize, setParams },
    tableParams: { page, pageSize, sortBy, sortOrder },
    queryParams,
    queryOptions,
    filterState,
  } = useAsset();

  const { data, isLoading: queryLoading, isError, refetch } = useAssetsControllerGetTechnologyAssets(
    queryParams,
    {
      query: {
        ...queryOptions.query,
        queryKey: ['technology', ...queryOptions.query.queryKey],
      },
    },
  );

  const technologyAssets = data?.data ?? [];
  const total = data?.total ?? 0;

  const { isLoading, failed } = assetListStatus(
    { data, isLoading: queryLoading, isError },
    { enabled: queryOptions.query.enabled, invalid: filterState.invalid },
  );

  if (failed)
    return (
      <DataTableError
        message={t('assets.errors.technology')}
        onRetry={refetch}
      />
    );

  return (
    <>
      <TabsContent value="technology">
        <AssetResults total={total} isLoading={isLoading}>
          <CollapsibleDataTable
            data={technologyAssets}
            columns={technologyAssetsColumn}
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
            collapsibleElement={(row) => {
              const techFilter = row.technology.version
                ? `${row.technology.name}:${row.technology.version}`
                : row.technology.name;
              return (
                <AssetTable term={{ field: 'tech', value: techFilter }} />
              );
            }}
          />
        </AssetResults>
      </TabsContent>
    </>
  );
}
