import type { NodeKind } from './node-kind';

/** The same direction this many times with no finding in between is stuck */
export const STAGNATION_THRESHOLD = 3;

export interface StagnationEvent {
  kind: NodeKind;
  title: string;
}

/**
 * Lowercased, punctuation and spacing removed. Digits and letters of every
 * script stay, so `scan port 80` and `scan port 443` are different directions.
 */
export function normalizeIntentTitle(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Directions the planner keeps repeating without a finding since the first
 * time. `events` is the intents and findings of a task in creation order
 * (other kinds are ignored). A finding clears every count, because each
 * earlier direction was first asked before it. Returns the normalized titles,
 * in the order they first reached the threshold.
 */
export function detectStagnation(
  events: readonly StagnationEvent[],
  threshold = STAGNATION_THRESHOLD,
): string[] {
  let counts = new Map<string, number>();
  const flagged: string[] = [];
  for (const event of events) {
    if (event.kind === 'finding') {
      counts = new Map();
      flagged.length = 0;
      continue;
    }
    if (event.kind !== 'intent') continue;
    const key = normalizeIntentTitle(event.title);
    if (!key) continue;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count === threshold) flagged.push(key);
  }
  return flagged;
}
