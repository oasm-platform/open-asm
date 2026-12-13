import { describe, expect, it } from 'vitest';
import { decodeFilter } from '@/components/filter-builder/filter-model';
import { countryAssetsSearch } from './country-assets-search';

describe('countryAssetsSearch', () => {
  it('targets the IP tab filtered by country equality', () => {
    const search = countryAssetsSearch('VN');
    expect(search.tab).toBe('ip');
    expect(decodeFilter(search.where)).toEqual({
      logic: 'and',
      items: [{ field: 'country', op: 'eq', value: 'VN' }],
    });
  });
});
