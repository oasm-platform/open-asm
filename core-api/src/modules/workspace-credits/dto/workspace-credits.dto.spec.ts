import { toIsoDate } from './workspace-credits.dto';

describe('toIsoDate', () => {
  // Under a UTC clock the first two pass either way
  it.each([
    ['2027-01-15T14:30:00', '2027-01-15T14:30:00.000Z'],
    ['2027-01-15 14:30', '2027-01-15T14:30:00.000Z'],
    ['2027-01-15', '2027-01-15T00:00:00.000Z'],
    ['2027-01-15T14:30:00Z', '2027-01-15T14:30:00.000Z'],
    ['2027-01-15T14:30:00+07:00', '2027-01-15T07:30:00.000Z'],
    ['2027-01-15T14:30:00-0130', '2027-01-15T16:00:00.000Z'],
  ])('reads %s as %s', (value, expected) => {
    expect(toIsoDate({ value })).toEqual(new Date(expected));
  });

  it('leaves anything else to @IsDate', () => {
    expect(toIsoDate({ value: '15/01/2027' })).toBe('15/01/2027');
    expect(toIsoDate({ value: 1 })).toBe(1);
  });
});
