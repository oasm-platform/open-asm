/** `DataTable`'s `rowSelection` (row id -> checked) for a set of selected ids. */
export function idsToRowSelection(ids: Iterable<string>): Record<string, boolean> {
  return Object.fromEntries(Array.from(ids, (id) => [id, true]));
}

/** The ids a `DataTable` `rowSelection` has checked. */
export function rowSelectionToIds(rowSelection: Record<string, boolean>): Set<string> {
  return new Set(Object.keys(rowSelection).filter((id) => rowSelection[id]));
}
