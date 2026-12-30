/**
 * The rules of a grant: how much it may hold and when it can be spent. A grant
 * is valid on the half-open window `[startsAt, expiresAt)`.
 */
import { InvalidInputError } from '@/common/errors/domain.errors';
import { periodStart } from './credit-period';

export const MAX_CREDIT_AMOUNT = 1_000_000_000;
export const MAX_GRANT_LIFETIME_YEARS = 5;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface GrantExpiryInput {
  startsAt: Date;
  /** Exactly one of `expiresAt` and `expiresInDays` is given. */
  expiresAt?: Date | null;
  expiresInDays?: number | null;
}

export interface GrantWindow {
  startsAt: Date;
  expiresAt: Date;
  revokedAt?: Date | null;
  remaining: number;
}

/** Applies to every credit amount: granted, debited or refunded. */
export function assertCreditAmount(amount: number): void {
  if (!Number.isInteger(amount) || amount < 1 || amount > MAX_CREDIT_AMOUNT) {
    throw new InvalidInputError(
      `amount must be an integer from 1 to ${MAX_CREDIT_AMOUNT}`,
    );
  }
}

/**
 * The absolute expiry of a new grant. It is fixed when the grant is requested,
 * so a slow queue never moves it.
 */
export function resolveExpiresAt(input: GrantExpiryInput): Date {
  const { startsAt } = input;
  const absolute = input.expiresAt ?? null;
  const days = input.expiresInDays ?? null;

  if (Number.isNaN(startsAt.getTime())) {
    throw new InvalidInputError('startsAt must be a valid date');
  }

  let resolved: Date;
  if (absolute !== null && days === null) {
    if (Number.isNaN(absolute.getTime())) {
      throw new InvalidInputError('expiresAt must be a valid date');
    }
    resolved = new Date(absolute.getTime());
  } else if (absolute === null && days !== null) {
    if (!Number.isInteger(days) || days < 1) {
      throw new InvalidInputError('expiresInDays must be a positive integer');
    }
    // UTC has no daylight saving, so a day is always 24 hours.
    resolved = new Date(startsAt.getTime() + days * MS_PER_DAY);
  } else {
    throw new InvalidInputError(
      'Provide exactly one of expiresAt or expiresInDays',
    );
  }

  // Calendar years, so 29 February is handled like a credit period. Negated
  // because a huge `days` leaves the range of `Date`, and NaN must be refused.
  const latest = periodStart(startsAt, MAX_GRANT_LIFETIME_YEARS * 12);
  if (!(resolved.getTime() <= latest.getTime())) {
    throw new InvalidInputError(
      `expiresAt must be within ${MAX_GRANT_LIFETIME_YEARS} years of startsAt`,
    );
  }
  if (resolved.getTime() <= startsAt.getTime()) {
    throw new InvalidInputError('expiresAt must be after startsAt');
  }

  return resolved;
}

/** Whether the grant counts towards the balance, and can be debited, at `at`. */
export function isUsable(grant: GrantWindow, at: Date): boolean {
  return (
    (grant.revokedAt ?? null) === null &&
    grant.remaining > 0 &&
    grant.startsAt.getTime() <= at.getTime() &&
    at.getTime() < grant.expiresAt.getTime()
  );
}
