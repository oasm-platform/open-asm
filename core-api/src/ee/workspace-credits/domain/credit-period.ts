/**
 * Monthly credit periods, computed in UTC from the anchor of the current plan.
 *
 * Period `n` is `[anchor + n months, anchor + (n + 1) months)`. It is always
 * derived from the anchor, never from the previous period, so a day clamped to
 * a short month (31 Jan -> 28 Feb) returns to the anchor day afterwards.
 */

/** How far ahead of the database clock a plan's anchor may be. */
export const MAX_ANCHOR_SKEW_MS = 5 * 60 * 1000;

export interface CreditPeriod {
  /** 0 for the period that starts at the anchor. */
  index: number;
  /** Inclusive. */
  start: Date;
  /** Exclusive: this instant already belongs to the next period. */
  end: Date;
}

function assertValidDate(value: Date, name: string): void {
  if (Number.isNaN(value.getTime())) {
    throw new RangeError(`${name} must be a valid date`);
  }
}

/** `month` is zero-based. */
function daysInMonth(year: number, month: number): number {
  // Day 0 of the next month is the last day of this one. `setUTCFullYear`
  // rather than `Date.UTC`, which reads years 0-99 as 1900-1999.
  const lastDay = new Date(0);
  lastDay.setUTCFullYear(year, month + 1, 0);
  return lastDay.getUTCDate();
}

/** The start of period `n`: the anchor moved forward by `n` calendar months. */
export function periodStart(anchor: Date, n: number): Date {
  assertValidDate(anchor, 'anchor');
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError('period index must be a non-negative integer');
  }

  const months = anchor.getUTCMonth() + n;
  const year = anchor.getUTCFullYear() + Math.floor(months / 12);
  const month = months % 12;
  const day = Math.min(anchor.getUTCDate(), daysInMonth(year, month));

  // Copying the anchor keeps its time of day, milliseconds included.
  const start = new Date(anchor.getTime());
  start.setUTCFullYear(year, month, day);
  return start;
}

/**
 * The period that contains `at`.
 *
 * @throws RangeError when `at` is before the anchor: no period exists there.
 */
export function periodAt(anchor: Date, at: Date): CreditPeriod {
  assertValidDate(anchor, 'anchor');
  assertValidDate(at, 'at');
  if (at.getTime() < anchor.getTime()) {
    throw new RangeError('at must not be before the period anchor');
  }

  // The period starting in the calendar month of `at` is the answer, unless it
  // starts later in that month than `at`: then it is the one before.
  let index =
    (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
    at.getUTCMonth() -
    anchor.getUTCMonth();
  if (periodStart(anchor, index).getTime() > at.getTime()) {
    index -= 1;
  }

  return {
    index,
    start: periodStart(anchor, index),
    end: periodStart(anchor, index + 1),
  };
}
