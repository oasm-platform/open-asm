import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GetAssetsQueryDto } from './assets.dto';
import { GetTlsQueryDto } from './tls.dto';

const errorsFor = async (
  cls: typeof GetAssetsQueryDto | typeof GetTlsQueryDto,
  filter: string,
) => validate(plainToInstance(cls, { filter }) as object);

describe('filter query param', () => {
  const valid = JSON.stringify({
    logic: 'and',
    items: [{ field: 'host', op: 'contains', value: 'api' }],
  });

  it.each([GetAssetsQueryDto, GetTlsQueryDto])(
    '%p parses a valid JSON filter',
    async (cls) => {
      const dto = plainToInstance(cls, { filter: valid });
      expect(dto.filter).toEqual(JSON.parse(valid));
      expect(await validate(dto as object)).toHaveLength(0);
    },
  );

  it.each([
    ['malformed JSON', '{bad'],
    [
      'unknown field',
      JSON.stringify({
        logic: 'and',
        items: [{ field: 'x', op: 'eq', value: 'a' }],
      }),
    ],
  ])('rejects %s', async (_, filter) => {
    const errors = await errorsFor(GetAssetsQueryDto, filter);
    expect(errors.map((e) => e.property)).toContain('filter');
  });

  const countryFilter = (op: string, value: unknown) =>
    JSON.stringify({ logic: 'and', items: [{ field: 'country', op, value }] });

  it.each([
    ['eq', 'VN'],
    ['neq', 'US'],
    ['in', ['VN', 'US']],
    ['notIn', ['DE']],
  ])('accepts a country %s filter', async (op, value) => {
    const errors = await errorsFor(GetAssetsQueryDto, countryFilter(op, value));
    expect(errors).toHaveLength(0);
  });

  it.each([
    ['contains', 'contains', 'V'],
    ['a lower-case code', 'eq', 'vn'],
    ['an alpha-3 code', 'eq', 'VNM'],
    ['a code with a digit', 'eq', 'V1'],
    ['an empty value', 'eq', ''],
    ['a list with an invalid code', 'in', ['VN', 'xx']],
  ])('rejects a country filter with %s', async (_, op, value) => {
    const errors = await errorsFor(GetAssetsQueryDto, countryFilter(op, value));
    expect(errors.map((e) => e.property)).toContain('filter');
  });
});
