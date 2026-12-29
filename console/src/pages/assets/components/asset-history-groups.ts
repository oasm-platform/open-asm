import type { AssetHistoryEventDto } from '@/services/apis/gen/queries';

const MERGE_WINDOW_MS = 10 * 60 * 1000;

/** Findings and issues are things of their own, and without ports there is nothing to merge. */
const mergeable = (event: AssetHistoryEventDto): boolean =>
  event.ports.length > 0 && !event.vulnerability && !event.issue;

const sharesPort = (a: AssetHistoryEventDto, b: AssetHistoryEventDto): boolean =>
  a.ports.some((port) => b.ports.includes(port));

const sameChanges = (a: AssetHistoryEventDto, b: AssetHistoryEventDto): boolean =>
  a.changes.length === b.changes.length &&
  a.changes.every((change, i) => {
    const other = b.changes[i];
    return change.field === other.field && change.from === other.from && change.to === other.to;
  });

/**
 * Shows the same event on several ports once. `events` is newest first; an
 * older one joins a newer one of the last 10 minutes, unless something else
 * happened to its ports in between: "went down" must not end up above
 * "came back".
 */
export function groupAssetHistory(events: AssetHistoryEventDto[]): AssetHistoryEventDto[] {
  const times = events.map((event) => Date.parse(event.at));
  const groups: Array<{ event: AssetHistoryEventDto; index: number; time: number }> = [];

  /** The newest of the events before `index` that keeps it from moving further up. */
  const barrierOf = (index: number): number => {
    const event = events[index];
    for (let i = index - 1; i >= 0 && times[i] - times[index] <= MERGE_WINDOW_MS; i--) {
      const between = events[i];
      if (times[i] !== times[index] && between.category === event.category && sharesPort(between, event)) {
        return i;
      }
    }
    return -1;
  };

  events.forEach((event, index) => {
    if (mergeable(event)) {
      const barrier = barrierOf(index);
      // Backwards: the groups are newest first, so this can stop early.
      for (let i = groups.length - 1; i >= 0; i--) {
        const group = groups[i];
        if (group.index <= barrier || group.time - times[index] > MERGE_WINDOW_MS) break;
        if (
          group.event.kind === event.kind &&
          mergeable(group.event) &&
          sameChanges(group.event, event) &&
          !sharesPort(group.event, event)
        ) {
          const ports = [...group.event.ports, ...event.ports].sort((a, b) => a - b);
          group.event = { ...group.event, ports };
          return;
        }
      }
    }
    groups.push({ event, index, time: times[index] });
  });

  return groups.map((group) => group.event);
}
