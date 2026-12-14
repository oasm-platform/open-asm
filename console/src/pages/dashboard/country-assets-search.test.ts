import { describe, expect, it } from 'vitest';
import { countryAssetsSearch } from './country-assets-search';

describe('countryAssetsSearch', () => {
  it('targets the IP tab filtered by country equality', () => {
    expect(countryAssetsSearch('VN')).toEqual({ tab: 'ip', q: 'country:VN' });
  });
});
