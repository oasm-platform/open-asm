import { useCallback, useMemo, useState } from 'react';

const NONE: Record<string, boolean> = {};

/**
 * Row selection of a list that refetches: kept by record id, so the checks stay on the same records when a refetch
 * reorders the rows, and an id that is no longer among `rows` is not selected any more. Pass the same ids to the table
 * (`getRowId`) and `rowSelection` / `setRowSelection` to its row-selection props.
 *
 * `scope` names what the selection belongs to (filter, page, page size, sort...): when it changes the selection starts
 * empty, because the rows on screen are other records.
 */
export function useRowSelectionById<T extends { id: string }>(rows: readonly T[], scope: string) {
  const [state, setState] = useState<{ scope: string; checked: Record<string, boolean> }>({ scope, checked: NONE });
  // Another scope: forget the old selection for good (not just hide it), or it would come back when the scope returns
  // to what it was. Set during render, so no render ever shows the old checks next to the new rows.
  if (state.scope !== scope) setState({ scope, checked: NONE });
  const checked = state.scope === scope ? state.checked : NONE;

  const rowSelection = useMemo(
    () => (checked === NONE ? NONE : Object.fromEntries(rows.filter((row) => checked[row.id]).map((row) => [row.id, true]))),
    [rows, checked],
  );
  const selected = useMemo(() => rows.filter((row) => rowSelection[row.id]), [rows, rowSelection]);

  // A callback made for an older scope (a bulk action that completes after the user moved on) must not touch the
  // selection of the scope that is shown now.
  const setRowSelection = useCallback(
    (next: Record<string, boolean>) => setState((prev) => (prev.scope === scope ? { scope, checked: next } : prev)),
    [scope],
  );
  const clear = useCallback(() => setState((prev) => (prev.scope === scope ? { scope, checked: NONE } : prev)), [scope]);

  return { rowSelection, setRowSelection, selected, clear };
}
