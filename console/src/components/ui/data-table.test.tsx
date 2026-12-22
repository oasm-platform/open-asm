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

  it('hands the selected records to selectionActions, which replace the column headers', () => {
    const actions = vi.fn((selected: Row[]) => <span>{selected.map((r) => r.name).join('+')}</span>);
    render(table({ tableState: { rowSelection: { a: true, b: true } }, selectionActions: actions }));
    expect(screen.getByText('Alpha+Beta')).toBeInTheDocument();
    expect(actions).toHaveBeenLastCalledWith(rows, expect.objectContaining({ clear: expect.any(Function) }));
    expect(screen.queryByRole('columnheader', { name: 'Name' })).not.toBeInTheDocument();
  });

  it('clears the selection through the clear control of selectionActions', () => {
    const onChange = vi.fn();
    render(
      table({
        tableState: { rowSelection: { a: true } },
        onRowSelectionChange: onChange,
        selectionActions: (_selected, { clear }) => <button onClick={clear}>clear</button>,
      }),
    );
    screen.getByText('clear').click();
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it('keeps the records of a selection made on a page that is no longer shown', () => {
    const onCheck = vi.fn();
    const { rerender } = render(table({ onCheck, rowSelection: { a: true } }));
    rerender(table({ onCheck, rowSelection: { a: true }, data: [{ id: 'c', name: 'Gamma' }] }));
    expect(onCheck).toHaveBeenLastCalledWith([rows[0]]);
  });

  it('does not report the same records again on a re-render', () => {
    const onCheck = vi.fn();
    const { rerender } = render(table({ onCheck, rowSelection: { a: true } }));
    rerender(table({ onCheck, rowSelection: { a: true } }));
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it('does not report again when data is rebuilt with the same selection', () => {
    const onCheck = vi.fn();
    const copy = () => rows.map((row) => ({ ...row }));
    const { rerender } = render(table({ onCheck, rowSelection: { a: true }, data: copy() }));
    rerender(table({ onCheck, rowSelection: { a: true }, data: copy() }));
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it('locks the box of a row that is not selectable and skips it on select-all', () => {
    const onChange = vi.fn();
    render(table({ isRowSelectable: (row) => row.id !== 'a', onRowSelectionChange: onChange }));
    expect(checks()[0]).toBeDisabled();
    screen.getByRole('checkbox', { name: 'Select all' }).click();
    expect(onChange).toHaveBeenLastCalledWith({ b: true });
  });

  it('gives the header box and the row boxes the same cell, so they line up', () => {
    render(table());
    const header = screen.getByRole('checkbox', { name: 'Select all' }).closest('th');
    const cell = checks()[0].closest('td');
    for (const el of [header, cell]) {
      expect(el).toHaveClass('w-10', 'px-0');
    }
  });

  it('hands a change to onRowSelectionChange, computed from the selection it shows', () => {
    const onChange = vi.fn();
    render(table({ tableState: { rowSelection: { a: true } }, onRowSelectionChange: onChange }));
    checks()[1].click();
    expect(onChange).toHaveBeenLastCalledWith({ a: true, b: true });
  });
});
