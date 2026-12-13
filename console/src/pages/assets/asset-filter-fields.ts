import type { Filter, FilterFieldConfig, FilterOp, FilterSuggestion } from '@/components/filter-builder/filter-model';
import {
  type AssetLocationDto, type GetManyGetHostAssetsDTODto, type GetManyGetIpAssetsDTODto, type GetManyGetPortAssetsDTODto,
  type GetManyGetStatusCodeAssetsDTODto, type GetManyGetTagAssetsDTODto, type GetManyGetTechnologyAssetsDTODto,
  type GetManyGetTlsResponseDtoDto, type GetManyGetUrlAssetsDTODto, type GetManyProjectListItemDtoDto,
  useAssetsControllerGetHostAssets, useAssetsControllerGetIpAssets,
  useAssetsControllerGetPortAssets, useAssetsControllerGetStatusCodeAssets, useAssetsControllerGetTagAssets,
  useAssetsControllerGetTechnologyAssets, useAssetsControllerGetTlsAssets, useAssetsControllerGetUrlAssets,
  useProjectsControllerGetMany, useStatisticControllerGetAssetLocations,
} from '@/services/apis/gen/queries';
import { countryName, t } from '@/lib/i18n-dictionary';
import { useAsset } from './context/asset-context';

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
// shortcut: loose IPv6 shape check; the server's isIP is authoritative and returns 400 on a miss.
const IPV6 = /^[0-9a-f:]+(:\d{1,3}(\.\d{1,3}){3})?$/i;
const isIp = (v: string) => IPV4.test(v) || (v.includes(':') && IPV6.test(v));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCidr = (v: string) => {
  const [addr, prefix, extra] = v.split('/');
  if (extra !== undefined || !/^\d{1,3}$/.test(prefix ?? '')) return false;
  const max = IPV4.test(addr) ? 32 : isIp(addr) ? 128 : 0;
  return max > 0 && Number(prefix) <= max;
};

// Suggestions are scoped by target + typed text only (not the applied filter,
// which would hide every value not already selected).
function useScope(search: string) {
  const { targetId } = useAsset();
  return { targetIds: targetId ? [targetId] : undefined, value: search || undefined, limit: 20, page: 1 };
}
const opts = <T,>(enabled: boolean, select: (d: T) => FilterSuggestion[]) => ({ query: { enabled, select } });
const toOptions = (values: Array<string | number | undefined | null>): FilterSuggestion[] =>
  [...new Set(values.filter((v) => v !== undefined && v !== null && v !== '').map(String))].map((v) => ({ value: v, label: v }));

// Countries the workspace has IPs in (the dashboard's source), matched on the typed name or code.
const toCountryOptions = (locations: AssetLocationDto[], search: string): FilterSuggestion[] => {
  const needle = search.trim().toLowerCase();
  return locations
    .map((l) => ({ value: l.countryCode, label: countryName(l.countryCode, l.country) }))
    .filter((o) => !needle || o.label.toLowerCase().includes(needle) || o.value.toLowerCase().includes(needle));
};

const wrap = (r: { data?: FilterSuggestion[]; isFetching: boolean }) => ({ options: r.data ?? [], isFetching: r.isFetching });
const BOOLEAN_OPTIONS: FilterSuggestion[] = [
  { value: 'true', label: 'true' },
  { value: 'false', label: 'false' },
];

export const ASSET_FILTER_FIELDS: FilterFieldConfig[] = [
  { key: 'host', get label() { return t('assets.filter.host'); }, operators: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetHostAssets(useScope(s), opts(on, (d: GetManyGetHostAssetsDTODto) => toOptions(d.data.map((e) => e.host))))) },
  { key: 'port', get label() { return t('assets.filter.port'); }, operators: ['eq', 'neq', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetPortAssets(useScope(s), opts(on, (d: GetManyGetPortAssetsDTODto) => toOptions(d.data.map((e) => e.port))))),
    validate: (v) => (/^\d{1,5}$/.test(v) && Number(v) <= 65535 ? null : t('assets.filter.portInvalid')) },
  { key: 'ip', get label() { return t('assets.filter.ip'); }, operators: ['eq', 'neq', 'in', 'notIn', 'inSubnet'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetIpAssets(useScope(s), opts(on, (d: GetManyGetIpAssetsDTODto) => toOptions(d.data.map((e) => e.ip))))),
    validate: (v, op: FilterOp) => (op === 'inSubnet' ? (isCidr(v) ? null : t('assets.filter.cidrInvalid', { value: v })) : isIp(v) ? null : t('assets.filter.ipInvalid', { value: v })) },
  { key: 'country', get label() { return t('assets.filter.country'); }, operators: ['eq', 'neq', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useStatisticControllerGetAssetLocations(opts(on, (d: AssetLocationDto[]) => toCountryOptions(d, s)))),
    // The server only accepts upper-case ISO 3166-1 alpha-2 codes.
    validate: (v) => (/^[A-Z]{2}$/.test(v) ? null : t('assets.filter.countryInvalid')) },
  { key: 'tech', get label() { return t('assets.filter.technology'); }, operators: ['eq', 'neq', 'contains', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetTechnologyAssets(useScope(s), opts(on, (d: GetManyGetTechnologyAssetsDTODto) => toOptions(d.data.map((e) => e.technology.name))))) },
  { key: 'url', get label() { return t('assets.filter.url'); }, operators: ['eq', 'contains', 'notContains', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetUrlAssets(useScope(s), opts(on, (d: GetManyGetUrlAssetsDTODto) => toOptions(d.data.map((e) => e.url))))) },
  { key: 'statusCode', get label() { return t('assets.filter.statusCode'); }, operators: ['eq', 'neq', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetStatusCodeAssets(useScope(s), opts(on, (d: GetManyGetStatusCodeAssetsDTODto) => toOptions(d.data.map((e) => e.statusCode))))),
    validate: (v) => (/^\d{3}$/.test(v) ? null : t('assets.filter.statusCodeInvalid')) },
  { key: 'tlsHost', get label() { return t('assets.filter.tlsHost'); }, operators: ['eq', 'neq', 'contains', 'in'],
    useSuggestions: (s, on) => {
      const { targetIds, limit, page } = useScope(s);
      return wrap(useAssetsControllerGetTlsAssets({ targetIds, limit, page, search: s || undefined }, opts(on, (d: GetManyGetTlsResponseDtoDto) => toOptions(d.data.map((e) => e.host)))));
    } },
  { key: 'tag', get label() { return t('assets.filter.tag'); }, operators: ['eq', 'neq', 'contains', 'in', 'notIn'],
    useSuggestions: (s, on) => wrap(useAssetsControllerGetTagAssets({ ...useScope(s), sortBy: 'assetCount', sortOrder: 'DESC' }, opts(on, (d: GetManyGetTagAssetsDTODto) => toOptions(d.data.map((e) => e.tag))))) },
  // What the latest finished scan found; each tab judges its own rows (host,
  // service or URL). `?isNew=true` links (notifications) migrate to this.
  { key: 'isNew', get label() { return t('assets.filter.new'); }, operators: ['eq'],
    useSuggestions: () => ({ options: BOOLEAN_OPTIONS, isFetching: false }),
    validate: (v) => (v === 'true' || v === 'false' ? null : t('assets.filter.newInvalid')) },
  // Hosts with (true) or without (false) a discovered service.
  { key: 'hasServices', get label() { return t('assets.filter.hasServices'); }, operators: ['eq'],
    useSuggestions: () => ({ options: BOOLEAN_OPTIONS, isFetching: false }),
    validate: (v) => (v === 'true' || v === 'false' ? null : t('assets.filter.newInvalid')) },
  { key: 'project', get label() { return t('assets.filter.project'); }, operators: ['eq', 'neq', 'in', 'notIn'],
    validate: (v) => (UUID.test(v) ? null : t('assets.filter.projectInvalid')),
    useSuggestions: (s, on) => {
      const { targetIds, limit, page } = useScope(s);
      return wrap(useProjectsControllerGetMany({ targetIds, limit, page, search: s || undefined, status: 'all' },
        opts(on, (d: GetManyProjectListItemDtoDto) => d.data.map((g) => ({ value: g.id, label: g.name })))));
    } },
];

const HOST_ONLY_FIELDS = new Set(['hasServices']);

/**
 * The fields a tab offers. `hasServices` is about hosts, so only the Hosts tab
 * offers it, unless the applied filter already carries it (the chip must stay
 * editable after switching tabs).
 */
export function assetFilterFieldsFor(tab: string, applied?: Filter): FilterFieldConfig[] {
  if (tab === 'host') return ASSET_FILTER_FIELDS;
  const used = new Set(
    (applied?.items ?? []).flatMap((item) => ('conditions' in item ? item.conditions : [item])).map((c) => c.field),
  );
  return ASSET_FILTER_FIELDS.filter((f) => !HOST_ONLY_FIELDS.has(f.key) || used.has(f.key));
}
