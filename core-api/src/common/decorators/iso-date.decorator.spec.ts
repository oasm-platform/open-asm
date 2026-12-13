import { plainToInstance } from 'class-transformer';
import { IsOptional, validateSync } from 'class-validator';
import { IsIsoDate } from './iso-date.decorator';

class Range {
  @IsOptional()
  @IsIsoDate()
  from?: string;
}
const errorsOf = (body: unknown) => validateSync(plainToInstance(Range, body)).map((e) => e.property);

describe('@IsIsoDate', () => {
  it.each([
    ['a date', '2026-01-31'],
    ['a leap day', '2028-02-29'],
    ['a UTC datetime', '2026-01-31T10:00:00Z'],
    ['a zone-less datetime', '2026-01-31T10:00:00'],
    ['an offset datetime', '2026-01-31T10:00:00+07:00'],
    ['a datetime with a fraction', '2026-01-31T10:00:00.123Z'],
    ['nothing (optional)', undefined],
  ])('accepts %s', (_label, from) => {
    expect(errorsOf({ from })).toEqual([]);
  });

  it.each([
    ['Feb 30', '2026-02-30'],
    ['a non-leap Feb 29', '2026-02-29'],
    ['month 13', '2026-13-01'],
    ['hour 24', '2026-01-31T24:00:00Z'],
    ['an ISO week date', '2026-W05-1'],
    ['an ordinal date', '2026-031'],
    ['a basic-format date', '20260131'],
    ['a space separator', '2026-01-31 10:00:00'],
    ['free text', 'yesterday'],
    ['SQL', "2026-01-01'; DROP TABLE x;--"],
    ['an empty string', ''],
    ['an array', ['2026-01-31']],
    ['a number', 20260131],
  ])('rejects %s', (_label, from) => {
    expect(errorsOf({ from })).toEqual(['from']);
  });
});
