import { encodeFilter } from '@/components/filter-builder/filter-model';

/** Search params for /assets: the IP tab filtered to one country (ISO 3166-1 alpha-2, upper-case). */
export const countryAssetsSearch = (countryCode: string) => ({
  tab: 'ip',
  where: encodeFilter({
    logic: 'and',
    items: [{ field: 'country', op: 'eq', value: countryCode }],
  }),
});
