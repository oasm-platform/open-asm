/** Pure rules of a stored plan snapshot. */
import type { WorkspacePlan } from './workspace-plan.entity';

type Snapshot = WorkspacePlan['snapshot'];

/** How far ahead of the database clock the credits accept an anchor. */
const MAX_ANCHOR_SKEW_MS = 5 * 60 * 1000;

export interface EffectivePlan {
  planCode: string;
  entitlements: Snapshot['current'];
  /** The change still to come, all null without one. */
  next: Snapshot['next'];
  nextPlanCode: string | null;
  nextEffectiveAt: Date | null;
}

/** What applies at `now`: the next plan once it is due, otherwise the current one. */
export function effectivePlan(
  { planCode, snapshot }: Pick<WorkspacePlan, 'planCode' | 'snapshot'>,
  now: Date,
): EffectivePlan {
  const { current, next, nextPlanCode } = snapshot;
  const nextEffectiveAt = snapshot.nextEffectiveAt ? new Date(snapshot.nextEffectiveAt) : null;

  if (next && nextEffectiveAt && now.getTime() >= nextEffectiveAt.getTime()) {
    return {
      planCode: nextPlanCode ?? planCode,
      entitlements: next,
      next: null,
      nextPlanCode: null,
      nextEffectiveAt: null,
    };
  }
  return { planCode, entitlements: current, next, nextPlanCode, nextEffectiveAt };
}

export interface NextAnchor {
  anchor: Date;
  /** Why the received anchor was not taken. */
  refused: string | null;
}

/**
 * The anchor to give the credits. They reject an anchor that moves back or lies
 * over 5 minutes ahead; the stored one is kept then, so that the rest of the
 * snapshot still applies.
 */
export function nextAnchor(stored: Date, received: Date, now: Date): NextAnchor {
  if (received.getTime() < stored.getTime()) {
    return { anchor: stored, refused: 'earlier than the stored one' };
  }
  if (received.getTime() > now.getTime() + MAX_ANCHOR_SKEW_MS) {
    return { anchor: stored, refused: 'more than 5 minutes ahead of the clock' };
  }
  return { anchor: received, refused: null };
}
