import { assetTerm } from '@/pages/assets/asset-links';

/** Search params for /assets: the IP tab filtered to one country (ISO 3166-1 alpha-2, upper-case). */
export const countryAssetsSearch = (countryCode: string) => ({
  tab: 'ip',
  q: assetTerm('country', countryCode),
});
