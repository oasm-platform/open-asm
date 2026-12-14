// Date helpers for the `q` language. Everything is UTC: the API contract uses ISO-8601 UTC strings,
// so "today" is the UTC calendar day and results never depend on the browser time zone.
//
// Relative tokens: @today | @now, optionally followed by +/-N and a unit h|d|w|m|y
// (hours, days, weeks, calendar months, calendar years), e.g. @today-7d, @today+1w, @now-12h.
// @today and offsets in d/w/m/y are "day granular" (they name a whole UTC day); @now and any
// h offset name an instant.

export type RelativeUnit = 'h' | 'd' | 'w' | 'm' | 'y';
export type RelativeBase = 'today' | 'now';
export interface RelativeDate {
  base: RelativeBase;
  sign: 1 | -1;
  amount: number;
  /** null when there is no offset (a zero offset is normalised to none). */
  unit: RelativeUnit | null;
}

export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_OFFSET_DIGITS = 4;

const RELATIVE_RE = /^@(today|now)(?:([+-])(\d{1,4})([hdwmy]))?$/i;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?([Zz]|[+-]\d{2}:\d{2})?$/;
const CANONICAL_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const MAX_RELATIVE_DIGITS = MAX_OFFSET_DIGITS;

/** Years outside 1..9999 cannot be written as a 4-digit ISO year, so they are rejected everywhere. */
export function isSafeDate(d: Date): boolean {
  const t = d.getTime();
  if (Number.isNaN(t)) return false;
  const y = d.getUTCFullYear();
  return y >= 1 && y <= 9999;
}

function makeUtc(y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0): Date | null {
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h, mi, s, ms);
  // Date silently rolls 2026-02-31 over to March; reject anything that moved.
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date;
}

export const startOfDayUtc = (d: Date): Date => new Date(d.getTime() - (((d.getTime() % DAY_MS) + DAY_MS) % DAY_MS));
export const endOfDayUtc = (dayStart: Date): Date => new Date(dayStart.getTime() + DAY_MS - 1);
export const addDaysUtc = (d: Date, days: number): Date => new Date(d.getTime() + days * DAY_MS);

const daysInMonth = (y: number, monthIndex: number): number => {
  const probe = new Date(0);
  probe.setUTCFullYear(y, monthIndex + 1, 0);
  return probe.getUTCDate();
};

/** Adds calendar months, clamping the day of month (Jan 31 + 1m = Feb 28/29). */
export function addMonthsUtc(d: Date, months: number): Date {
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  const y = Math.floor(total / 12);
  const m = total - y * 12;
  const out = new Date(d.getTime());
  out.setUTCFullYear(y, m, Math.min(d.getUTCDate(), daysInMonth(y, m)));
  return out;
}

/** Parses @today / @now with an optional offset. Returns null for anything else. */
export function parseRelativeDate(raw: string): RelativeDate | null {
  const m = RELATIVE_RE.exec(raw);
  if (!m) return null;
  const amount = m[3] ? Number(m[3]) : 0;
  const base = m[1].toLowerCase() as RelativeBase;
  if (amount === 0) return { base, sign: 1, amount: 0, unit: null };
  return { base, sign: m[2] === '-' ? -1 : 1, amount, unit: m[4].toLowerCase() as RelativeUnit };
}

/** Canonical text of a relative date: lower case, no zero offset. */
export function formatRelativeDate(rel: RelativeDate): string {
  if (!rel.unit) return `@${rel.base}`;
  return `@${rel.base}${rel.sign < 0 ? '-' : '+'}${rel.amount}${rel.unit}`;
}

/** Day granular dates name a whole UTC day; the others name a single instant. */
export const isDayGranular = (rel: RelativeDate): boolean => rel.base === 'today' && rel.unit !== 'h';

/** Resolves against `now`; null when `now` is invalid or the result is outside years 1..9999. */
export function resolveRelativeDate(rel: RelativeDate, now: Date): Date | null {
  if (!isSafeDate(now)) return null;
  const base = rel.base === 'today' ? startOfDayUtc(now) : new Date(now.getTime());
  const n = rel.sign * rel.amount;
  let out: Date;
  switch (rel.unit) {
    case 'h': out = new Date(base.getTime() + n * HOUR_MS); break;
    case 'd': out = new Date(base.getTime() + n * DAY_MS); break;
    case 'w': out = new Date(base.getTime() + n * 7 * DAY_MS); break;
    case 'm': out = addMonthsUtc(base, n); break;
    case 'y': out = addMonthsUtc(base, n * 12); break;
    default: out = base;
  }
  return isSafeDate(out) ? out : null;
}

export type ParsedDate = { kind: 'day'; start: Date } | { kind: 'instant'; at: Date };

/**
 * Parses YYYY-MM-DD (a whole UTC day) or an ISO-8601 datetime (an instant; no zone means UTC,
 * an offset is converted to UTC). Returns null on any malformed or impossible date.
 */
export function parseAbsoluteDate(raw: string): ParsedDate | null {
  const day = DAY_RE.exec(raw);
  if (day) {
    const start = makeUtc(Number(day[1]), Number(day[2]), Number(day[3]));
    return start ? { kind: 'day', start } : null;
  }
  const m = DATETIME_RE.exec(raw);
  if (!m) return null;
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  const local = makeUtc(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0, ms);
  if (!local) return null;
  const zone = m[8];
  let offsetMinutes = 0;
  if (zone && zone.toUpperCase() !== 'Z') {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(4, 6));
    if (hours > 23 || minutes > 59) return null;
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (hours * 60 + minutes);
  }
  const at = new Date(local.getTime() - offsetMinutes * 60_000);
  return isSafeDate(at) ? { kind: 'instant', at } : null;
}

/** YYYY-MM-DD of a UTC instant. */
export const formatDay = (d: Date): string => d.toISOString().slice(0, 10);

export const isCanonicalIso = (s: string): boolean => CANONICAL_ISO_RE.test(s) && parseAbsoluteDate(s) !== null;
export const isMidnightIso = (s: string): boolean => isCanonicalIso(s) && s.endsWith('T00:00:00.000Z');
export const isEndOfDayIso = (s: string): boolean => isCanonicalIso(s) && s.endsWith('T23:59:59.999Z');
