/** Pure rules of a stored plan snapshot. */
import { periodAt } from '../workspace-credits/domain/credit-period';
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

/**
 * The allowance the credits should hold at `now`, which is what the period after
 * the running one starts with: the next plan's once it takes effect by the end
 * of the running period, the current one's until then. `anchor` is the one the
 * credits reset on.
 */
export function upcomingAllowance(
  plan: Pick<WorkspacePlan, 'planCode' | 'snapshot'>,
  anchor: Date,
  now: Date,
): number {
  const { entitlements, next, nextEffectiveAt } = effectivePlan(plan, now);
  // An anchor may be slightly ahead of this clock: its first period is running
  const { end } = periodAt(anchor, now < anchor ? anchor : now);
  const allowed = next && nextEffectiveAt && nextEffectiveAt <= end ? next : entitlements;
  return allowed.limits.monthlyCredits;
}

export interface NextAnchor {
  anchor: Date;
  /** Why the received anchor was not taken. */
  refused: string | null;
  /** It may be taken later, once the clock has come close enough. */
  retry: boolean;
}

/**
 * The anchor to give the credits. They reject an anchor that moves back or lies
 * over 5 minutes ahead; the stored one is kept then, so that the rest of the
 * snapshot still applies.
 */
export function nextAnchor(stored: Date, received: Date, now: Date): NextAnchor {
  if (received.getTime() < stored.getTime()) {
    return { anchor: stored, refused: 'earlier than the stored one', retry: false };
  }
  if (received.getTime() > now.getTime() + MAX_ANCHOR_SKEW_MS) {
    return { anchor: stored, refused: 'more than 5 minutes ahead of the clock', retry: true };
  }
  return { anchor: received, refused: null, retry: false };
}

export interface RevocationRule {
  mark: Date;
  /** The anchor of the plan that carries the mark. */
  anchor: Date;
  /** The monthly credits that plan allows at `now`. */
  allowance: number;
  now: Date;
}

/** Whether a monthly period of `anchor` begins at `startsAt`. */
const startsPeriod = (anchor: Date, startsAt: Date) =>
  startsAt.getTime() >= anchor.getTime() &&
  periodAt(anchor, startsAt).start.getTime() === startsAt.getTime();

/**
 * Whether a revocation takes a plan grant: every live one issued before the
 * mark, or opened by a reset of an older anchor. One on the new grid from the
 * mark on is kept, unless the plan allows nothing now.
 */
export function isRevocable(
  grant: { startsAt: Date; expiresAt: Date; revokedAt: Date | null },
  { mark, anchor, allowance, now }: RevocationRule,
): boolean {
  if (grant.revokedAt !== null || grant.expiresAt.getTime() <= now.getTime()) return false;
  return (
    grant.startsAt.getTime() < mark.getTime() ||
    allowance === 0 ||
    !startsPeriod(anchor, grant.startsAt)
  );
}
