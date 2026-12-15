import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetRunJobsQueryDto } from './get-run-jobs.dto';

const validate = (body: Record<string, unknown>) => {
  const dto = plainToInstance(GetRunJobsQueryDto, body);
  return { dto, errors: validateSync(dto).map((e) => e.property) };
};

describe('GetRunJobsQueryDto', () => {
  it('accepts an empty query and leaves limit to the service default', () => {
    const { dto, errors } = validate({});
    expect(errors).toEqual([]);
    expect(dto.limit).toBeUndefined();
    expect(dto.cursor).toBeUndefined();
    expect(dto.filter).toBeUndefined();
  });

  it('coerces limit from a query string and bounds it to 1..100', () => {
    expect(validate({ limit: '100' }).dto.limit).toBe(100);
    expect(validate({ limit: '1' }).errors).toEqual([]);
    for (const limit of ['0', '101', '-1', '1.5', 'abc']) {
      expect(validate({ limit }).errors).toEqual(['limit']);
    }
  });

  it('takes the cursor as an opaque bounded string', () => {
    expect(validate({ cursor: 'abc_-123' }).errors).toEqual([]);
    expect(validate({ cursor: 'x'.repeat(201) }).errors).toEqual(['cursor']);
  });

  it('parses a JSON filter string and validates the tree', () => {
    const good = JSON.stringify({
      logic: 'and',
      items: [{ field: 'status', op: 'in', value: ['failed'] }],
    });
    const { dto, errors } = validate({ filter: good });
    expect(errors).toEqual([]);
    expect(dto.filter).toEqual(JSON.parse(good));
  });

  it.each([
    ['not json', 'status:failed'],
    ['unknown field', JSON.stringify({ logic: 'and', items: [{ field: 'x', op: 'eq', value: 'a' }] })],
    ['bad status', JSON.stringify({ logic: 'and', items: [{ field: 'status', op: 'eq', value: 'running' }] })],
  ])('rejects an invalid filter (%s)', (_, filter) => {
    expect(validate({ filter }).errors).toEqual(['filter']);
  });
});
