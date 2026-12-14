import { render, screen } from '@testing-library/react';
import type { ColumnDef } from '@tanstack/react-table';
import { describe, expect, it, vi } from 'vitest';
import { DataTable } from './data-table';

interface Row {
  id: string;
  name: string;
}
const rows: Row[] = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
];
const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }];

function table(props: Partial<React.ComponentProps<typeof DataTable<Row, unknown>>> = {}) {
  return (
    <DataTable<Row, unknown>
      columns={columns}
      data={rows}
      page={1}
      pageSize={10}
      totalItems={2}
      showCheckBox
      getRowId={(row) => row.id}
      {...props}
    />
  );
}

const checks = () => screen.getAllByRole('checkbox', { name: 'Select row' });

describe('DataTable row selection source', () => {
  it('shows the selection it is given by rowSelection', () => {
    render(table({ rowSelection: { b: true } }));
    expect(checks().map((c) => c.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  it('lets tableState win over rowSelection, an empty one included (it says "nothing selected")', () => {
    render(table({ rowSelection: { b: true }, tableState: { rowSelection: {} } }));
    expect(checks().map((c) => c.getAttribute('aria-checked'))).toEqual(['false', 'false']);
  });

  it('reports the selected rows through onCheck whenever tableState changes them', () => {
    const onCheck = vi.fn();
    const { rerender } = render(table({ onCheck, tableState: { rowSelection: { a: true } } }));
    expect(onCheck).toHaveBeenLastCalledWith([rows[0]]);
    rerender(table({ onCheck, tableState: { rowSelection: { b: true } } }));
    expect(onCheck).toHaveBeenLastCalledWith([rows[1]]);
  });

  it('counts the rows of the selection it shows for the selection header', () => {
    render(table({ tableState: { rowSelection: { a: true, b: true } }, selectionHeader: (count) => <span>{count} chosen</span> }));
    expect(screen.getByText('2 chosen')).toBeInTheDocument();
  });

  it('hands a change to onRowSelectionChange, computed from the selection it shows', () => {
    const onChange = vi.fn();
    render(table({ tableState: { rowSelection: { a: true } }, onRowSelectionChange: onChange }));
    checks()[1].click();
    expect(onChange).toHaveBeenLastCalledWith({ a: true, b: true });
  });
});
