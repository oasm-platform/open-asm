// Lets a page pause polling while the user is working in the filter bar (suggestion popover or a dropdown is
// open): a refetch that swaps the rows under an open list is jarring and can drop the highlighted item.
//
//   const interacting = useFilterInteraction();
//   useQuery({ ..., refetchInterval: interacting ? false : 10_000 });
//
// A module-level store instead of a context: the bar and the page's query hook usually sit in different
// subtrees and nothing needs a provider.
import { useEffect, useId, useSyncExternalStore } from 'react';

const open = new Set<string>();
const listeners = new Set<() => void>();

function set(id: string, isOpen: boolean): void {
  if (isOpen === open.has(id)) return;
  if (isOpen) open.add(id);
  else open.delete(id);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while any filter popover is open. Use it to turn `refetchInterval` off. */
export function useFilterInteraction(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open.size > 0,
    () => false,
  );
}

/** For the filter components: report that a popover of theirs is open for as long as `isOpen` is true. */
export function useReportFilterInteraction(isOpen: boolean): void {
  const id = useId();
  useEffect(() => {
    set(id, isOpen);
    return () => set(id, false);
  }, [id, isOpen]);
}
