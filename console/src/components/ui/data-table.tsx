import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from '@tanstack/react-table';
import { ArrowDownNarrowWide, ArrowUpNarrowWide } from 'lucide-react';
import * as React from 'react';

import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import useDebounce from '@/hooks/use-debounce';
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from './pagination';

/**
 * The checkbox column: one width and one centring for the header, the selection bar and every row, so the select-all
 * box sits right above the row boxes. `px-0` replaces the cell padding that `[&:has([role=checkbox])]:pr-0` would
 * leave one-sided.
 */
const CHECKBOX_CELL = 'w-10 min-w-10 max-w-10 px-0';

// Define props interface
interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  isLoading?: boolean;
  filterColumnKey?: string;
  filterValue?: string;
  onRowClick?: (row: TData) => void;
  rowClassName?: string | ((row: TData) => string | undefined);
  onFilterChange?: (value: string) => void;
  filterPlaceholder?: string;
  showColumnVisibility?: boolean;
  showPagination?: boolean;
  page: number;
  pageSize: number;
  totalItems?: number;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  sortBy?: string;
  sortOrder?: 'ASC' | 'DESC';
  onSortChange?: (sortBy: string, sortOrder: 'ASC' | 'DESC') => void;
  emptyMessage?: string;
  filterComponents?: React.JSX.Element[];
  toolbarComponents?: React.JSX.Element[];
  isShowHeader?: boolean;
  isShowBorder?: boolean;
  tableState?: {
    rowSelection?: Record<string, boolean>;
  };
  /**
   * Row selection is keyed by this id (default: the row's index). Give a stable id (the record's) whenever the rows can
   * change under a selection (a refetch, a re-sort): by index, a checked box lands on whichever row moved into its place.
   */
  getRowId?: (row: TData, index: number) => string;
  /**
   * Controlled selection (row id -> checked). The table keeps whatever ids it is given, so a caller whose rows can
   * disappear (a delete, a filter) should drop those ids, e.g. with `useRowSelectionById`.
   */
  rowSelection?: Record<string, boolean>;
  onRowSelectionChange?: (rowSelection: Record<string, boolean>) => void;
  /**
   * Action buttons shown in place of the column headers while rows are selected (GitHub-style). It receives the
   * selected records themselves, not row ids, and `clear` to drop the selection (e.g. after a bulk action). Needs
   * `showCheckBox`.
   */
  selectionActions?: (
    selectedRows: TData[],
    controls: { clear: () => void },
  ) => React.ReactNode;
  /** Show a checkbox column (select-all in the header, one box per row) */
  showCheckBox?: boolean;
  /** Rows this returns false for keep a disabled box and are skipped by select-all. Default: every row. */
  isRowSelectable?: (row: TData) => boolean;
  /** Accessible name of a row's checkbox (e.g. the record's name). Default: "Select row". */
  getRowLabel?: (row: TData) => string;
  /** Accessible name of the select-all checkbox. Default: "Select all". */
  selectAllLabel?: string;
  /** `data-testid` put on every body row. */
  rowTestId?: string;
  /**
   * Fired when the selection changes, with the selected records. With `getRowId` the selection also covers rows of
   * pages already left, as long as they were shown by this table.
   */
  onCheck?: (selectedRows: TData[]) => void;
  /** Minimum number of rows to display (fills with empty placeholder rows) */
  minRows?: number;
  /** Error content rendered in place of the empty-message row when set */
  error?: React.ReactNode;
  /** Size columns from their defs (`size`) so they stay put when rows change. */
  fixedLayout?: boolean;
}

export function DataTable<TData, TValue>({
  columns,
  data,
  isLoading = false,
  filterColumnKey,
  filterValue = '',
  onFilterChange,
  onRowClick,
  rowClassName,
  filterPlaceholder,
  showPagination = true,
  page,
  pageSize,
  totalItems = 0,
  onPageChange,
  onPageSizeChange,
  sortBy,
  sortOrder,
  onSortChange,
  emptyMessage,
  toolbarComponents = [],
  filterComponents,
  isShowHeader = true,
  isShowBorder = true,
  tableState,
  getRowId,
  rowSelection: externalRowSelection,
  onRowSelectionChange,
  selectionActions,
  showCheckBox = false,
  isRowSelectable,
  getRowLabel,
  selectAllLabel,
  rowTestId,
  onCheck,
  minRows,
  error,
  fixedLayout = false,
}: DataTableProps<TData, TValue>) {
  const t = useT();
  const [columnVisibility, setColumnVisibility] =
    React.useState<VisibilityState>({});
  const [internalRowSelection, setInternalRowSelection] = React.useState<
    Record<string, boolean>
  >({});

  // The selection the table shows, most specific first: `tableState` (an empty one says "nothing selected" and wins
  // too), then `rowSelection`, then the table's own state. Everything below (header count, onCheck, updaters) reads it.
  const rowSelection = tableState?.rowSelection ?? externalRowSelection ?? internalRowSelection;
  const setRowSelection = React.useCallback(
    (
      updaterOrValue:
        | Record<string, boolean>
        | ((prev: Record<string, boolean>) => Record<string, boolean>),
    ) => {
      const newValue =
        typeof updaterOrValue === 'function'
          ? updaterOrValue(rowSelection)
          : updaterOrValue;
      if (onRowSelectionChange) {
        onRowSelectionChange(newValue);
      } else {
        setInternalRowSelection(newValue);
      }
    },
    [rowSelection, onRowSelectionChange],
  );

  const [searchValue, setSearchValue] = React.useState(filterValue);
  const debouncedSearchValue = useDebounce(searchValue, 500);

  React.useEffect(() => {
    onFilterChange?.(debouncedSearchValue);
  }, [debouncedSearchValue, onFilterChange]);

  const table = useReactTable({
    data,
    columns,
    state: {
      columnVisibility,
      rowSelection,
      pagination: { pageIndex: page - 1, pageSize }, // 0-based index for react-table
      sorting: sortBy ? [{ id: sortBy, desc: sortOrder === 'DESC' }] : [],
    },
    pageCount: Math.ceil(totalItems / pageSize),
    manualPagination: true,
    manualFiltering: true,
    manualSorting: true,
    enableRowSelection: isRowSelectable
      ? (row) => isRowSelectable(row.original)
      : true,
    getRowId,
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
  });

  // Records by row id, so a selection kept across pages still resolves to records once its page is gone. Without
  // `getRowId` ids are page indexes, which mean nothing off the page: only the rows shown can be selected records.
  // The cache is only written in an effect (after the page it holds was shown), so rendering stays pure: a row on the
  // page is read from the page, any other selected id from the cache.
  const recordsById = React.useRef(new Map<string, TData>());
  const pageRows = table.getRowModel().rows;
  const selectedRows: TData[] = getRowId
    ? Object.keys(rowSelection).flatMap((id) => {
        if (!rowSelection[id]) return [];
        const record =
          pageRows.find((row) => row.id === id)?.original ??
          recordsById.current.get(id);
        return record === undefined ? [] : [record];
      })
    : pageRows.filter((row) => row.getIsSelected()).map((row) => row.original);

  // Remember the page's records; drop those that are neither selected nor on the page (they can only come back by
  // being shown again).
  React.useEffect(() => {
    if (!getRowId) return;
    const shown = new Set<string>();
    for (const row of pageRows) {
      shown.add(row.id);
      recordsById.current.set(row.id, row.original);
    }
    for (const id of recordsById.current.keys()) {
      if (!rowSelection[id] && !shown.has(id)) recordsById.current.delete(id);
    }
  });

  // Fires when the selection changes, not on every render: callers set state from it, so a `data` rebuilt on every
  // render must not make it fire again. With `getRowId` the selection is its ids; without, the records themselves.
  const lastChecked = React.useRef<{ key: string; records: TData[] } | null>(null);
  React.useEffect(() => {
    if (!showCheckBox || !onCheck) return;
    const last = lastChecked.current;
    const key = getRowId
      ? Object.keys(rowSelection)
          .filter((id) => rowSelection[id])
          .join('\u0000')
      : '';
    const same = getRowId
      ? last?.key === key
      : last !== null &&
        last.records.length === selectedRows.length &&
        last.records.every((record, i) => record === selectedRows[i]);
    if (same) return;
    lastChecked.current = { key, records: selectedRows };
    onCheck(selectedRows);
  });

  const clearSelection = React.useCallback(() => setRowSelection({}), [setRowSelection]);

  // Handle column sorting
  const handleSort = (columnId: string) => {
    if (!onSortChange) return;
    const newSortOrder =
      sortBy === columnId && sortOrder === 'ASC' ? 'DESC' : 'ASC';
    onSortChange(columnId, newSortOrder);
  };

  // Generate pagination page numbers with ellipsis
  const getPaginationPages = () => {
    const pageCount = Math.ceil(totalItems / pageSize);
    const pages = Array.from({ length: pageCount }, (_, i) => i + 1).filter(
      (p) => p === 1 || p === pageCount || Math.abs(p - page) <= 2,
    );

    const mergedPages: (number | '...')[] = [];
    pages.forEach((curr, i) => {
      if (i === 0 || curr - pages[i - 1] === 1) {
        mergedPages.push(curr);
      } else {
        mergedPages.push('...', curr);
      }
    });

    return mergedPages;
  };

  const showSkeleton = isLoading && data.length === 0;
  const visibleColumns = table.getVisibleLeafColumns();
  const checkboxSize = showCheckBox ? 40 : 0;
  const columnSizeTotal =
    visibleColumns.reduce((sum, column) => sum + column.getSize(), 0) + checkboxSize;
  return (
    <div className="w-full">
      {(toolbarComponents.length > 0 ||
        filterColumnKey ||
        filterComponents) && (
        <div className="flex flex-col mb-2 gap-2 md:flex-row-reverse md:justify-between md:items-center">
          <div className="flex gap-2 flex-col md:flex-row w-full justify-end md:w-auto">
            {toolbarComponents.map((c, i) => (
              <div key={i}>{c}</div>
            ))}
          </div>
          {/* Filters sit beside the search and wrap under it when narrow;
              toolbarComponents (the actions) keep the right side */}
          <div className="flex flex-wrap items-center gap-2 md:min-w-0 md:flex-1">
            {filterColumnKey && (
              // Sizing lives on this wrapper: Input renders inside its own flex-col div, where
              // flex-1 on the <input> flexes its height (to ~28px) instead of its width.
              <div className="w-full md:min-w-48 md:flex-1 md:max-w-xs xl:max-w-sm">
                <Input
                  placeholder={filterPlaceholder ?? t('common.search')}
                  value={searchValue}
                  onChange={(e) => {
                    setSearchValue(e.target.value);
                  }}
                />
              </div>
            )}
            {filterComponents}
          </div>
        </div>
      )}

      {/* Table */}
      <div className={cn('my-4 rounded-lg', isShowBorder && 'border')}>
        <Table
          className={fixedLayout ? 'table-fixed' : undefined}
          style={fixedLayout ? { minWidth: columnSizeTotal } : undefined}
        >
          {fixedLayout && (
            <colgroup>
              {showCheckBox && (
                <col style={{ width: `${(checkboxSize / columnSizeTotal) * 100}%` }} />
              )}
              {visibleColumns.map((column) => (
                <col
                  key={column.id}
                  style={{ width: `${(column.getSize() / columnSizeTotal) * 100}%` }}
                />
              ))}
            </colgroup>
          )}
          {isShowHeader && (
            <TableHeader>
              {(() => {
                const selectAllCheckbox = (
                  <TableHead className={CHECKBOX_CELL}>
                    <div className="flex items-center justify-center">
                      <Checkbox
                        checked={
                          table.getIsAllPageRowsSelected() ||
                          (table.getIsSomePageRowsSelected() && 'indeterminate')
                        }
                        onCheckedChange={(value) =>
                          table.toggleAllPageRowsSelected(!!value)
                        }
                        aria-label={
                          selectAllLabel ?? t('components.dataTable.selectAll')
                        }
                      />
                    </div>
                  </TableHead>
                );

                if (showCheckBox && selectionActions && selectedRows.length > 0) {
                  // GitHub-style: the actions replace the column headers. The select-all box keeps the cell (and so
                  // the x position) it has in the normal header and in every row.
                  return (
                    <TableRow className="border-b! bg-muted/30">
                      {selectAllCheckbox}
                      <TableHead colSpan={visibleColumns.length} className="h-10">
                        {selectionActions(selectedRows, {
                          clear: clearSelection,
                        })}
                      </TableHead>
                    </TableRow>
                  );
                }

                // Normal header
                return table.getHeaderGroups().map((headerGroup) => (
                  <TableRow key={headerGroup.id} className="border-b!">
                    {showCheckBox && selectAllCheckbox}
                    {headerGroup.headers.map((header) => (
                      <TableHead
                        key={header.id}
                        onClick={() =>
                          header.column.getCanSort() &&
                          handleSort(header.column.id)
                        }
                        className={`whitespace-nowrap h-10 ${header.column.getCanSort() ? 'cursor-pointer' : ''}`}
                      >
                        <div className="flex items-center gap-2">
                          {flexRender(
                            header.column.columnDef.header,
                            header.getContext(),
                          )}
                          {sortBy === header.column.id &&
                            (sortOrder === 'ASC' ? (
                              <ArrowUpNarrowWide size={16} />
                            ) : (
                              <ArrowDownNarrowWide size={16} />
                            ))}
                        </div>
                      </TableHead>
                    ))}
                  </TableRow>
                ));
              })()}
            </TableHeader>
          )}
          <TableBody>
            {showSkeleton ? (
              [...Array(pageSize)].map((_, rowIndex) => (
                <TableRow key={`skeleton-${rowIndex}`}>
                  {showCheckBox && (
                    <TableCell className={CHECKBOX_CELL}>
                      <div className="mx-auto h-4 w-4 bg-muted rounded animate-pulse" />
                    </TableCell>
                  )}
                  {[...Array(table.getAllLeafColumns().length)].map(
                    (_, colIndex) => (
                      <TableCell key={`skeleton-cell-${colIndex}`}>
                        <div className="h-4 w-full bg-muted rounded animate-pulse" />
                      </TableCell>
                    ),
                  )}
                </TableRow>
              ))
            ) : table.getRowModel().rows.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  data-state={row.getIsSelected() && 'selected'}
                  data-testid={rowTestId}
                  className={cn(
                    typeof rowClassName === 'function'
                      ? rowClassName(row.original)
                      : rowClassName,
                    onRowClick && 'cursor-pointer hover:bg-muted/50',
                  )}
                  onClick={() => onRowClick?.(row.original)}
                >
                  {showCheckBox && (
                    <TableCell
                      className={cn(CHECKBOX_CELL, 'cursor-pointer')}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex items-center justify-center">
                        <Checkbox
                          checked={row.getIsSelected()}
                          disabled={!row.getCanSelect()}
                          onCheckedChange={(value) =>
                            row.toggleSelected(!!value)
                          }
                          aria-label={
                            getRowLabel?.(row.original) ??
                            t('components.dataTable.selectRow')
                          }
                        />
                      </div>
                    </TableCell>
                  )}
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext(),
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell
                  colSpan={
                    columns.length + (showCheckBox ? 1 : 0)
                  }
                  className="h-24 text-center text-muted-foreground"
                >
                  {error ?? emptyMessage ?? t('common.noData')}
                </TableCell>
              </TableRow>
            )}
            {minRows !== undefined &&
              table.getRowModel().rows.length < minRows &&
              [...Array(minRows - table.getRowModel().rows.length)].map(
                (_, idx) => (
                  <TableRow key={`placeholder-${idx}`}>
                    {showCheckBox && <TableCell className={CHECKBOX_CELL} />}
                    {[...Array(table.getAllLeafColumns().length)].map(
                      (_, colIndex) => (
                        <TableCell key={`placeholder-cell-${colIndex}`}>
                          <div className="h-4 w-full" />
                        </TableCell>
                      ),
                    )}
                  </TableRow>
                ),
              )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination */}
      {showPagination && (
        <div className="flex flex-row-reverse justify-end items-center px-2 my-4">
          <div className="hidden sm:flex items-center gap-2 my-5">
            <Select
              value={pageSize.toString()}
              onValueChange={(value) => onPageSizeChange?.(parseInt(value))}
            >
              <SelectTrigger className="w-[100px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[5, 10, 20, 50, 100].map((size) => (
                  <SelectItem
                    key={size}
                    value={size.toString()}
                    className="justify-center"
                  >
                    {size}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Pagination>
            <PaginationContent>
              <PaginationItem>
                <PaginationPrevious
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    onPageChange?.(page - 1);
                  }}
                  className={page <= 1 ? 'pointer-events-none opacity-50' : ''}
                />
              </PaginationItem>

              {getPaginationPages().map((p, idx) =>
                p === '...' ? (
                  <PaginationItem key={`ellipsis-${idx}`}>
                    <PaginationEllipsis />
                  </PaginationItem>
                ) : (
                  <PaginationItem key={p}>
                    <PaginationLink
                      href="#"
                      isActive={p === page}
                      onClick={(e) => {
                        e.preventDefault();
                        onPageChange?.(p as number);
                      }}
                    >
                      {p}
                    </PaginationLink>
                  </PaginationItem>
                ),
              )}

              <PaginationItem>
                <PaginationNext
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    onPageChange?.(page + 1);
                  }}
                  className={
                    page >= Math.ceil(totalItems / pageSize)
                      ? 'pointer-events-none opacity-50'
                      : ''
                  }
                />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        </div>
      )}
    </div>
  );
}
