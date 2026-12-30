import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLanguage } from '@/utils/languageState';
import { formatDate, fromNow, fromToday } from './date-locale';

describe('date-locale', () => {
  afterEach(() => {
    setLanguage('en');
    vi.useRealTimers();
  });

  it('counts days by the calendar, not by 24 hours', () => {
    vi.useFakeTimers({ now: new Date('2024-03-05T01:00:00') });
    expect(fromToday('2024-03-05T00:10:00')).toBe('today');
    expect(fromToday('2024-03-04T23:50:00')).toBe('yesterday');
    expect(fromToday('2024-02-20T12:00:00')).toBe('14 days ago');
    expect(fromToday('2024-01-04T12:00:00')).toBe('2 months ago');
    setLanguage('es');
    expect(fromToday('2024-03-04T12:00:00')).toBe('ayer');
  });

  it('formats in the UI language', () => {
    expect(formatDate('2024-03-05T10:00:00', 'dd MMM yyyy')).toBe('05 Mar 2024');
    setLanguage('vi');
    expect(fromNow(Date.now() - 3 * 3600_000)).toBe('khoảng 3 giờ trước');
  });

  it('returns a dash for missing or invalid dates', () => {
    expect(formatDate(undefined, 'yyyy')).toBe('—');
    expect(fromNow(null)).toBe('—');
    expect(fromNow('not a date')).toBe('—');
    expect(fromToday(null)).toBe('—');
  });
});
