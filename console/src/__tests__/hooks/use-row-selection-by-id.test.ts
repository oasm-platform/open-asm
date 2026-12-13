import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useRowSelectionById } from '@/hooks/use-row-selection-by-id';

const row = (id: string) => ({ id });

describe('useRowSelectionById', () => {
  it('keeps the selection on the same ids when the rows are reordered', () => {
    const { result, rerender } = renderHook(({ rows }) => useRowSelectionById(rows, 'a'), {
      initialProps: { rows: [row('1'), row('2'), row('3')] },
    });
    act(() => result.current.setRowSelection({ '2': true }));
    expect(result.current.selected).toEqual([row('2')]);

    rerender({ rows: [row('3'), row('2'), row('1')] });
    expect(result.current.rowSelection).toEqual({ '2': true });
    expect(result.current.selected).toEqual([row('2')]);
  });

  it('does not select an id that is not among the rows, and takes it back when it returns', () => {
    const { result, rerender } = renderHook(({ rows }) => useRowSelectionById(rows, 'a'), {
      initialProps: { rows: [row('1'), row('2')] },
    });
    act(() => result.current.setRowSelection({ '1': true, '2': true }));

    rerender({ rows: [row('2')] });
    expect(result.current.rowSelection).toEqual({ '2': true });
    expect(result.current.selected).toEqual([row('2')]);

    rerender({ rows: [row('1'), row('2')] });
    expect(result.current.rowSelection).toEqual({ '1': true, '2': true });
  });

  it('starts empty when the scope changes', () => {
    const rows = [row('1'), row('2')];
    const { result, rerender } = renderHook(({ scope }) => useRowSelectionById(rows, scope), {
      initialProps: { scope: 'page 1' },
    });
    act(() => result.current.setRowSelection({ '1': true }));
    rerender({ scope: 'page 2' });
    expect(result.current.rowSelection).toEqual({});
    expect(result.current.selected).toEqual([]);
  });

  it('does not bring an old selection back when the scope returns to what it was', () => {
    const rows = [row('1'), row('2')];
    const { result, rerender } = renderHook(({ scope }) => useRowSelectionById(rows, scope), {
      initialProps: { scope: 'page 1' },
    });
    act(() => result.current.setRowSelection({ '1': true }));
    rerender({ scope: 'page 2' });
    expect(result.current.selected).toEqual([]);

    rerender({ scope: 'page 1' });
    expect(result.current.rowSelection).toEqual({});
    expect(result.current.selected).toEqual([]);
  });

  it('selects on the new scope after a change and keeps that selection', () => {
    const rows = [row('1'), row('2')];
    const { result, rerender } = renderHook(({ scope }) => useRowSelectionById(rows, scope), {
      initialProps: { scope: 'page 1' },
    });
    act(() => result.current.setRowSelection({ '1': true }));
    rerender({ scope: 'page 2' });
    act(() => result.current.setRowSelection({ '2': true }));
    expect(result.current.selected).toEqual([row('2')]);
    rerender({ scope: 'page 2' });
    expect(result.current.selected).toEqual([row('2')]);
  });

  it('ignores a clear or a change from a callback made for an older scope (a bulk action that finishes late)', () => {
    const rows = [row('1'), row('2')];
    const { result, rerender } = renderHook(({ scope }) => useRowSelectionById(rows, scope), {
      initialProps: { scope: 'page 1' },
    });
    const { clear: staleClear, setRowSelection: staleSet } = result.current;
    act(() => staleSet({ '1': true }));
    rerender({ scope: 'page 2' });
    act(() => result.current.setRowSelection({ '2': true }));

    act(() => staleClear()); // the action on page 1 completes now
    act(() => staleSet({ '1': true, '2': true }));
    expect(result.current.selected).toEqual([row('2')]);
  });

  it('clears', () => {
    const rows = [row('1')];
    const { result } = renderHook(() => useRowSelectionById(rows, 'a'));
    act(() => result.current.setRowSelection({ '1': true }));
    act(() => result.current.clear());
    expect(result.current.selected).toEqual([]);
  });
});
