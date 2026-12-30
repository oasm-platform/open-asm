import * as fs from 'fs';
import * as path from 'path';
import { periodAt, periodStart } from './credit-period';

interface PeriodVector {
  anchor: string;
  at: string;
  start: string;
  end: string;
}

const vectors = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'credit-period.vectors.json'), 'utf8'),
) as PeriodVector[];

const utc = (iso: string): Date => new Date(iso);

const starts = (anchor: string, count: number): string[] =>
  Array.from({ length: count }, (_, n) =>
    periodStart(utc(anchor), n).toISOString(),
  );

describe('periodStart', () => {
  it('keeps the anchor day and time of day each month', () => {
    expect(starts('2026-01-15T14:30:00.000Z', 3)).toEqual([
      '2026-01-15T14:30:00.000Z',
      '2026-02-15T14:30:00.000Z',
      '2026-03-15T14:30:00.000Z',
    ]);
  });

  it('clamps to the month end and returns to the anchor day afterwards', () => {
    expect(starts('2026-01-31T09:00:00.000Z', 5)).toEqual([
      '2026-01-31T09:00:00.000Z',
      '2026-02-28T09:00:00.000Z',
      '2026-03-31T09:00:00.000Z',
      '2026-04-30T09:00:00.000Z',
      '2026-05-31T09:00:00.000Z',
    ]);
  });

  it('uses 29 February in a leap year', () => {
    expect(periodStart(utc('2028-01-31T09:00:00.000Z'), 1)).toEqual(
      utc('2028-02-29T09:00:00.000Z'),
    );
  });

  it('goes back to the 29th after a 29 February anchor', () => {
    expect(periodStart(utc('2028-02-29T12:00:00.000Z'), 1)).toEqual(
      utc('2028-03-29T12:00:00.000Z'),
    );
    expect(periodStart(utc('2028-02-29T12:00:00.000Z'), 12)).toEqual(
      utc('2029-02-28T12:00:00.000Z'),
    );
  });

  it('keeps milliseconds', () => {
    expect(periodStart(utc('2026-01-30T10:15:30.250Z'), 1)).toEqual(
      utc('2026-02-28T10:15:30.250Z'),
    );
  });

  it('does not mutate or alias the anchor', () => {
    const anchor = utc('2026-01-31T09:00:00.000Z');
    const first = periodStart(anchor, 0);
    periodStart(anchor, 1);

    expect(first).not.toBe(anchor);
    expect(anchor).toEqual(utc('2026-01-31T09:00:00.000Z'));
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects period index %p',
    (n) => {
      expect(() => periodStart(utc('2026-01-15T00:00:00.000Z'), n)).toThrow(
        RangeError,
      );
    },
  );

  it('rejects an invalid anchor', () => {
    expect(() => periodStart(new Date('nope'), 0)).toThrow(RangeError);
  });
});

describe('periodAt', () => {
  it('reads a non-empty vector file', () => {
    expect(vectors.length).toBeGreaterThan(20);
  });

  it.each(vectors)(
    'anchor $anchor at $at is [$start, $end)',
    ({ anchor, at, start, end }) => {
      const period = periodAt(utc(anchor), utc(at));

      expect(period.start.toISOString()).toBe(start);
      expect(period.end.toISOString()).toBe(end);
      expect(periodStart(utc(anchor), period.index)).toEqual(period.start);
      expect(periodStart(utc(anchor), period.index + 1)).toEqual(period.end);
    },
  );

  it('numbers periods from 0 at the anchor', () => {
    const anchor = utc('2026-01-15T14:30:00.000Z');

    expect(periodAt(anchor, anchor).index).toBe(0);
    expect(periodAt(anchor, utc('2026-02-15T14:30:00.000Z')).index).toBe(1);
    expect(periodAt(anchor, utc('2027-01-15T14:29:59.999Z')).index).toBe(11);
    expect(periodAt(anchor, utc('2027-01-15T14:30:00.000Z')).index).toBe(12);
  });

  it('finds a far period without stepping through the ones before it', () => {
    const setUTCFullYear = jest.spyOn(Date.prototype, 'setUTCFullYear');
    const period = periodAt(
      utc('2026-01-31T09:00:00.000Z'),
      utc('9026-01-31T09:00:00.000Z'),
    );
    const calls = setUTCFullYear.mock.calls.length;
    setUTCFullYear.mockRestore();

    expect(period.index).toBe(84_000);
    expect(calls).toBeLessThan(10);
  });

  it('rejects a time before the anchor', () => {
    expect(() =>
      periodAt(
        utc('2026-01-15T14:30:00.000Z'),
        utc('2026-01-15T14:29:59.999Z'),
      ),
    ).toThrow(RangeError);
  });

  it('rejects invalid dates', () => {
    const valid = utc('2026-01-15T00:00:00.000Z');

    expect(() => periodAt(new Date('nope'), valid)).toThrow(RangeError);
    expect(() => periodAt(valid, new Date('nope'))).toThrow(RangeError);
  });
});
