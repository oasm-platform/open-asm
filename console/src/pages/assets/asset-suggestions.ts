// Value suggestions of the assets filter bar: a hook that routes a field's `suggest.id` to the list endpoint behind it.
import type { FieldSuggestionsHook, SuggestionOption } from '@/components/filter-bar';
import { countryName } from '@/lib/i18n-dictionary';
import {
  type AssetLocationDto,
  type GetManyGetHostAssetsDTODto,
  type GetManyGetIpAssetsDTODto,
  type GetManyGetPortAssetsDTODto,
  type GetManyGetStatusCodeAssetsDTODto,
  type GetManyGetTagAssetsDTODto,
  type GetManyGetTechnologyAssetsDTODto,
  type GetManyGetTlsResponseDtoDto,
  type GetManyGetUrlAssetsDTODto,
  type GetManyProjectListItemDtoDto,
  useAssetsControllerGetHostAssets,
  useAssetsControllerGetIpAssets,
  useAssetsControllerGetPortAssets,
  useAssetsControllerGetStatusCodeAssets,
  useAssetsControllerGetTagAssets,
  useAssetsControllerGetTechnologyAssets,
  useAssetsControllerGetTlsAssets,
  useAssetsControllerGetUrlAssets,
  useProjectsControllerGetMany,
  useStatisticControllerGetAssetLocations,
} from '@/services/apis/gen/queries';
import { useAsset } from './context/asset-context';

const SUGGESTION_LIMIT = 20;

const toOptions = (values: Array<string | number | undefined | null>): SuggestionOption[] =>
  [...new Set(values.filter((v) => v !== undefined && v !== null && v !== '').map(String))].map((value) => ({ value, label: value }));

// Countries the workspace has IPs in (the dashboard's source), matched on the typed name or code.
export function toCountryOptions(locations: AssetLocationDto[], search: string): SuggestionOption[] {
  const needle = search.trim().toLowerCase();
  return locations
    .map((l) => ({ value: l.countryCode, label: countryName(l.countryCode, l.country) }))
    .filter((o) => !needle || o.label.toLowerCase().includes(needle) || o.value.toLowerCase().includes(needle));
}

const query = <T,>(enabled: boolean, select: (data: T) => SuggestionOption[]) => ({ query: { enabled, select } });

/**
 * `FieldSuggestionsHook` for the assets page. Suggestions are scoped by target and typed text only, never by the
 * applied filter (that would hide every value that is not already selected). A React hook cannot be called
 * conditionally, so every endpoint is wired and only the one of the field's `suggest.id` is enabled.
 */
export const useAssetSuggestions: FieldSuggestionsHook = (field, search, enabled) => {
  const { targetId } = useAsset();
  const id = field.suggest?.kind === 'remote' ? field.suggest.id : undefined;
  const on = (name: string) => enabled && id === name;
  const scope = { targetIds: targetId ? [targetId] : undefined, value: search || undefined, limit: SUGGESTION_LIMIT, page: 1 };
  const searchScope = { targetIds: scope.targetIds, limit: SUGGESTION_LIMIT, page: 1, search: search || undefined };

  const results = {
    host: useAssetsControllerGetHostAssets(scope, query(on('host'), (d: GetManyGetHostAssetsDTODto) => toOptions(d.data.map((e) => e.host)))),
    port: useAssetsControllerGetPortAssets(scope, query(on('port'), (d: GetManyGetPortAssetsDTODto) => toOptions(d.data.map((e) => e.port)))),
    ip: useAssetsControllerGetIpAssets(scope, query(on('ip'), (d: GetManyGetIpAssetsDTODto) => toOptions(d.data.map((e) => e.ip)))),
    country: useStatisticControllerGetAssetLocations(query(on('country'), (d: AssetLocationDto[]) => toCountryOptions(d, search))),
    tech: useAssetsControllerGetTechnologyAssets(scope, query(on('tech'), (d: GetManyGetTechnologyAssetsDTODto) => toOptions(d.data.map((e) => e.technology.name)))),
    url: useAssetsControllerGetUrlAssets(scope, query(on('url'), (d: GetManyGetUrlAssetsDTODto) => toOptions(d.data.map((e) => e.url)))),
    statusCode: useAssetsControllerGetStatusCodeAssets(scope, query(on('statusCode'), (d: GetManyGetStatusCodeAssetsDTODto) => toOptions(d.data.map((e) => e.statusCode)))),
    tlsHost: useAssetsControllerGetTlsAssets(searchScope, query(on('tlsHost'), (d: GetManyGetTlsResponseDtoDto) => toOptions(d.data.map((e) => e.host)))),
    tag: useAssetsControllerGetTagAssets(
      { ...scope, sortBy: 'assetCount', sortOrder: 'DESC' },
      query(on('tag'), (d: GetManyGetTagAssetsDTODto) => toOptions(d.data.map((e) => e.tag))),
    ),
    project: useProjectsControllerGetMany(
      { ...searchScope, status: 'all' },
      query(on('project'), (d: GetManyProjectListItemDtoDto) => d.data.map((g): SuggestionOption => ({ value: g.id, label: g.name }))),
    ),
  } satisfies Record<string, { data?: SuggestionOption[]; isFetching: boolean }>;

  const active = id !== undefined && id in results ? results[id as keyof typeof results] : undefined;
  return { options: active?.data ?? [], isFetching: active?.isFetching ?? false };
};
