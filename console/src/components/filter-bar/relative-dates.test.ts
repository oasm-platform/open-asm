import { describe, expect, it } from 'vitest';
import {
  addMonthsUtc, formatRelativeDate, isCanonicalIso, isDayGranular, isEndOfDayIso, isMidnightIso,
  parseAbsoluteDate, parseRelativeDate, resolveRelativeDate, startOfDayUtc,
} from './relative-dates';

const NOW = new Date('2026-03-15T10:30:45.123Z');
const resolve = (raw: string, now = NOW) => {
  const rel = parseRelativeDate(raw);
  return rel ? resolveRelativeDate(rel, now)?.toISOString() : undefined;
};

describe('parseRelativeDate / resolveRelativeDate', () => {
  it('resolves @today to the start of the UTC day and @now to the instant', () => {
    expect(resolve('@today')).toBe('2026-03-15T00:00:00.000Z');
    expect(resolve('@now')).toBe('2026-03-15T10:30:45.123Z');
  });
  it('applies offsets in every unit', () => {
    expect(resolve('@today-7d')).toBe('2026-03-08T00:00:00.000Z');
    expect(resolve('@today+1w')).toBe('2026-03-22T00:00:00.000Z');
    expect(resolve('@now-12h')).toBe('2026-03-14T22:30:45.123Z');
    expect(resolve('@today-1m')).toBe('2026-02-15T00:00:00.000Z');
    expect(resolve('@today-1y')).toBe('2025-03-15T00:00:00.000Z');
  });
  it('is case-insensitive and normalises the canonical text', () => {
    expect(formatRelativeDate(parseRelativeDate('@TODAY-7D')!)).toBe('@today-7d');
    expect(formatRelativeDate(parseRelativeDate('@today+0d')!)).toBe('@today');
    expect(formatRelativeDate(parseRelativeDate('@now+3h')!)).toBe('@now+3h');
  });
  it('clamps the day of month when adding months', () => {
    expect(addMonthsUtc(new Date('2026-01-31T00:00:00.000Z'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(addMonthsUtc(new Date('2028-01-31T00:00:00.000Z'), 1).toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(addMonthsUtc(new Date('2026-03-15T00:00:00.000Z'), -15).toISOString()).toBe('2024-12-15T00:00:00.000Z');
  });
  it('marks only @today with day-or-larger units as day granular', () => {
    expect(isDayGranular(parseRelativeDate('@today')!)).toBe(true);
    expect(isDayGranular(parseRelativeDate('@today-3d')!)).toBe(true);
    expect(isDayGranular(parseRelativeDate('@today-3h')!)).toBe(false);
    expect(isDayGranular(parseRelativeDate('@now')!)).toBe(false);
  });
  it('rejects malformed tokens and out-of-range results', () => {
    for (const bad of ['@', '@yesterday', '@today-', '@today-7', '@today-7x', '@today-12345d', '@today -7d', 'today', '@today--7d']) {
      expect(parseRelativeDate(bad), bad).toBeNull();
    }
    expect(resolve('@today-9999y')).toBeUndefined();
    expect(resolve('@today', new Date(Number.NaN))).toBeUndefined();
  });
  it('handles instants before 1970 when taking the start of day', () => {
    expect(startOfDayUtc(new Date('1969-12-31T23:59:59.999Z')).toISOString()).toBe('1969-12-31T00:00:00.000Z');
  });
});

describe('parseAbsoluteDate', () => {
  it('parses a date-only value as a whole day', () => {
    const d = parseAbsoluteDate('2026-01-31');
    expect(d?.kind).toBe('day');
    expect(d?.kind === 'day' && d.start.toISOString()).toBe('2026-01-31T00:00:00.000Z');
  });
  it('parses datetimes as instants, converting offsets and defaulting to UTC', () => {
    const iso = (s: string) => {
      const d = parseAbsoluteDate(s);
      return d?.kind === 'instant' ? d.at.toISOString() : null;
    };
    expect(iso('2026-01-01T10:00:00Z')).toBe('2026-01-01T10:00:00.000Z');
    expect(iso('2026-01-01T10:00')).toBe('2026-01-01T10:00:00.000Z');
    expect(iso('2026-01-01T10:00:00.5Z')).toBe('2026-01-01T10:00:00.500Z');
    expect(iso('2026-01-01T10:00:00+02:00')).toBe('2026-01-01T08:00:00.000Z');
    expect(iso('2026-01-01T00:30:00-05:00')).toBe('2026-01-01T05:30:00.000Z');
  });
  it('rejects impossible and malformed dates', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '0000-01-01', '2026-1-1', '2026-01-01T24:00', '2026-01-01T10:60', '2026-01-01T10:00+25:00', 'x', '']) {
      expect(parseAbsoluteDate(bad), bad).toBeNull();
    }
    expect(parseAbsoluteDate('2028-02-29')).not.toBeNull();
    expect(parseAbsoluteDate('2026-02-29')).toBeNull();
  });
});

describe('ISO predicates', () => {
  it('recognises canonical, midnight and end-of-day strings', () => {
    expect(isCanonicalIso('2026-01-01T00:00:00.000Z')).toBe(true);
    expect(isCanonicalIso('2026-01-01')).toBe(false);
    expect(isMidnightIso('2026-01-01T00:00:00.000Z')).toBe(true);
    expect(isMidnightIso('2026-01-01T00:00:00.001Z')).toBe(false);
    expect(isEndOfDayIso('2026-01-01T23:59:59.999Z')).toBe(true);
    expect(isEndOfDayIso('2026-02-30T23:59:59.999Z')).toBe(false);
  });
});
