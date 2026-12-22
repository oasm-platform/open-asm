import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { useServerDataTable } from '@/hooks/useServerDataTable';
import { useT } from '@/lib/i18n-dictionary';
import { idsToRowSelection, rowSelectionToIds } from '@/lib/row-selection';
import {
  useProjectsControllerAddAssets,
  useProjectsControllerGetAssetCandidates,
} from '@/services/apis/gen/queries';
import type { ColumnDef } from '@tanstack/react-table';
import { PlusIcon } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useInvalidateProjects } from '../project-utils';

interface Asset {
  id: string;
  value: string;
  createdAt: string;
  updatedAt: string;
  targetId?: string;
  target?: {
    id: string;
    value: string;
  };
}

interface SelectAssetsDialogProps {
  projectId: string;
  trigger?: React.ReactNode;
  onAssetsAdded?: () => void;
}

export const SelectAssetsDialog: React.FC<SelectAssetsDialogProps> = ({
  projectId,
  trigger,
  onAssetsAdded,
}) => {
  const t = useT();
  const invalidate = useInvalidateProjects();
  const [open, setOpen] = useState(false);

  // Selected assets for adding to the project
  const [selectedAssets, setSelectedAssets] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<string>('');

  // Mutations
  const addAssetsMutation = useProjectsControllerAddAssets();
  const addAsset = addAssetsMutation.mutate;

  // Queries for assets not in the project
  const {
    tableParams: { page, pageSize, sortBy, sortOrder },
    tableHandlers: { setPage, setPageSize, setParams },
  } = useServerDataTable({
    isUpdateSearchQueryParam: false,
    defaultPageSize: 10,
  });

  const assetsNotInProjectQuery = useProjectsControllerGetAssetCandidates(
    projectId,
    { page, limit: pageSize, sortBy, sortOrder, search: filter },
    { query: { enabled: open } },
  );

  // Handle adding selected assets to the project
  const handleAddSelectedAssets = useCallback(() => {
    if (selectedAssets.size === 0) return;

    addAsset(
      {
        id: projectId,
        data: { assetIds: Array.from(selectedAssets) },
      },
      {
        onSuccess: () => {
          setSelectedAssets(new Set());
          setOpen(false);
          void invalidate();
          onAssetsAdded?.();
        },
      },
    );
  }, [selectedAssets, addAsset, projectId, invalidate, onAssetsAdded]);

  // Columns for assets not in the project; the checkbox column is the table's own
  const assetsNotInProjectColumns: ColumnDef<Asset>[] = useMemo(
    () => [
      {
        accessorKey: 'value',
        header: t('projects.selectAssets.hostValue'),
      },
      {
        accessorKey: 'createdAt',
        header: t('projects.selectAssets.createdAt'),
        cell: ({ row }) =>
          new Date(row.original.createdAt).toLocaleDateString(),
      },
    ],
    [t],
  );

  const handleRowClick = useCallback((row: Asset) => {
    setSelectedAssets((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(row.id)) {
        newSet.delete(row.id);
      } else {
        newSet.add(row.id);
      }
      return newSet;
    });
  }, []);

  const rowSelection = useMemo(
    () => idsToRowSelection(selectedAssets),
    [selectedAssets],
  );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger || (
          <Button variant="outline">
            <PlusIcon className="h-4 w-4" />
            {t('common.add')}
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-4xl max-h-[80vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>{t('projects.selectAssets.title')}</DialogTitle>
          <DialogDescription>
            {t('projects.selectAssets.description')}
          </DialogDescription>
        </DialogHeader>
        <div className="py-4">
          <DataTable
            columns={assetsNotInProjectColumns}
            data={assetsNotInProjectQuery.data?.data || []}
            isLoading={assetsNotInProjectQuery.isLoading}
            page={assetsNotInProjectQuery.data?.page || 1}
            pageSize={assetsNotInProjectQuery.data?.limit || 10}
            sortBy={sortBy}
            sortOrder={sortOrder}
            filterValue={filter}
            onFilterChange={setFilter}
            filterColumnKey="value"
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
            onSortChange={(col, order) => {
              setParams({ sortBy: col, sortOrder: order });
            }}
            totalItems={assetsNotInProjectQuery.data?.total || 0}
            onRowClick={handleRowClick}
            showCheckBox
            getRowId={(row) => row.id}
            rowSelection={rowSelection}
            onRowSelectionChange={(next) =>
              setSelectedAssets(rowSelectionToIds(next))
            }
          />
        </div>
        <DialogFooter className="flex sm:justify-between">
          <div className="text-sm text-muted-foreground">
            {t('projects.selectAssets.selected', {
              n: selectedAssets.size,
              total: assetsNotInProjectQuery.data?.total || 0,
            })}
          </div>
          <Button
            type="submit"
            onClick={handleAddSelectedAssets}
            disabled={selectedAssets.size === 0 || addAssetsMutation.isPending}
          >
            {addAssetsMutation.isPending
              ? t('projects.selectAssets.adding')
              : t('projects.selectAssets.addHosts', { n: selectedAssets.size })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
