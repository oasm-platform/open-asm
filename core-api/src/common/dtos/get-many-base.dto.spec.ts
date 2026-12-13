import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetManyBaseQueryParams } from './get-many-base.dto';

const run = (body: unknown) => {
  const dto = plainToInstance(GetManyBaseQueryParams, body);
  return { dto, errors: validateSync(dto).map((e) => e.property) };
};

describe('GetManyBaseQueryParams page and limit', () => {
  it('defaults to page 1, limit 10', () => {
    const { dto, errors } = run({});
    expect(errors).toEqual([]);
    expect([dto.page, dto.limit]).toEqual([1, 10]);
  });

  it.each([
    [{ page: '1', limit: '10' }, 1, 10],
    [{ page: '10000', limit: '100' }, 10_000, 100],
    [{ page: 3, limit: 25 }, 3, 25],
  ])('accepts %j', (body, page, limit) => {
    const { dto, errors } = run(body);
    expect(errors).toEqual([]);
    expect([dto.page, dto.limit]).toEqual([page, limit]);
  });

  it.each([
    ['page=1e300', { page: '1e300' }],
    ['page=1.5', { page: '1.5' }],
    ['page=abc', { page: 'abc' }],
    ['page=0', { page: '0' }],
    ['page=-1', { page: '-1' }],
    ['page=10001', { page: '10001' }],
    ['page=99999999999999999999', { page: '99999999999999999999' }],
    ['page=Infinity', { page: 'Infinity' }],
    ['page=NaN', { page: 'NaN' }],
    ['page= (empty)', { page: '' }],
    ['page=1&page=2', { page: ['1', '2'] }],
    ['page={}', { page: { a: 1 } }],
    ['page=1e3 (exponent form)', { page: '1e3' }],
    ['page=0x10', { page: '0x10' }],
    ['page=true', { page: 'true' }],
  ])('rejects %s', (_label, body) => {
    expect(run(body).errors).toEqual(['page']);
  });

  it.each([
    ['limit=1e3x', { limit: '1e3x' }],
    ['limit=1e300', { limit: '1e300' }],
    ['limit=2.5', { limit: '2.5' }],
    ['limit=abc', { limit: 'abc' }],
    ['limit=0', { limit: '0' }],
    ['limit=101', { limit: '101' }],
    ['limit=-5', { limit: '-5' }],
    ['limit=1&limit=2', { limit: ['1', '2'] }],
    ['limit= (empty)', { limit: '' }],
  ])('rejects %s', (_label, body) => {
    expect(run(body).errors).toEqual(['limit']);
  });
});
