import { isIP, isUUID } from 'class-validator';
import {
  compileFilter,
  IsFilterTree,
  validateFilter,
  type FilterCondition,
  type FilterFieldSpec,
  type FilterGroup,
  type FilterLogic,
  type FilterOp,
  type FilterSchema,
  type FilterTree,
} from '@/common/utils/filter-tree';

import { freshRunSql } from './fresh-runs';

export { parseFilterParam } from '@/common/utils/filter-tree';

export type AssetFilterField =
  | 'host' | 'port' | 'ip' | 'country' | 'tech' | 'url' | 'statusCode' | 'tlsHost' | 'tag' | 'project' | 'isNew' | 'hasServices';
export type AssetFilterOp = FilterOp;
export type AssetFilterLogic = FilterLogic;
export type AssetFilterCondition = FilterCondition<AssetFilterField>;
export type AssetFilterGroup = FilterGroup<AssetFilterField>;
export type AssetFilter = FilterTree<AssetFilterField>;

function isCidr(v: string): boolean {
  const [addr, prefix, extra] = v.split('/');
  if (extra !== undefined || !prefix || !/^\d{1,3}$/.test(prefix) || addr.includes('%')) return false;
  const version = isIP(addr, 4) ? 32 : isIP(addr, 6) ? 128 : 0;
  return version > 0 && Number(prefix) <= version;
}

const OPS: Record<AssetFilterField, readonly FilterOp[]> = {
  host: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'],
  port: ['eq', 'neq', 'in', 'notIn'],
  ip: ['eq', 'neq', 'in', 'notIn', 'inSubnet'],
  country: ['eq', 'neq', 'in', 'notIn'],
  tech: ['eq', 'neq', 'contains', 'in', 'notIn'],
  url: ['eq', 'contains', 'notContains', 'in', 'notIn'],
  statusCode: ['eq', 'neq', 'in', 'notIn'],
  tlsHost: ['eq', 'neq', 'contains', 'in'],
  tag: ['eq', 'neq', 'contains', 'in', 'notIn'],
  project: ['eq', 'neq', 'in', 'notIn'],
  isNew: ['eq'],
  hasServices: ['eq'],
};

const CHECKS: Partial<Record<AssetFilterField, FilterFieldSpec['check']>> = {
  ip: (v, op) => (op === 'inSubnet' ? isCidr(v) : isIP(v) && !v.includes('%')), // inet rejects zone ids -> would be a 500
  port: (v) => /^\d{1,5}$/.test(v) && Number(v) <= 65535,
  country: (v) => /^[A-Z]{2}$/.test(v),
  statusCode: (v) => /^\d{3}$/.test(v),
  project: (v) => isUUID(v),
  isNew: (v) => v === 'true' || v === 'false',
  hasServices: (v) => v === 'true' || v === 'false',
};

/**
 * Which row a list's `isNew` condition is about: the service (the default, so
 * every service-derived tab shows what the scan added), the host itself (the
 * Hosts tab), or the discovered URL (the URLs tab, whose service scope is
 * correlated with its `du` row).
 */
export type NewRowsScope = 'service' | 'asset' | 'url';
const NEW_ROW_RUN: Record<NewRowsScope, string> = {
  service: 'asset_service."jobHistoryId"',
  asset: 'asset."jobHistoryId"',
  url: 'du."jobHistoryId"',
};
// `isNew = true` keeps what the latest finished scan found, `= false` the rest.
const isNewSql = (scope: NewRowsScope): Pick<FilterFieldSpec, 'any'> => ({
  any: (p) =>
    `(${freshRunSql(NEW_ROW_RUN[scope], 'asset."targetId"')}) = ('true' = ANY(${p}))`,
});

const FIELD_SQL: Record<Exclude<AssetFilterField, 'isNew'>, Pick<FilterFieldSpec, 'any' | 'like' | 'subnet'>> = {
  host: {
    any: (p) => `asset.value = ANY(${p})`,
    like: (p) => `asset.value ILIKE ${p}`,
  },
  port: { any: (p) => `asset_service.port = ANY(${p})` },
  ip: {
    // Asset IPs = its DNS A/AAAA records (same source as the IP tab).
    any: (p) => `EXISTS (SELECT 1 FROM ip_observations io WHERE io."assetId" = asset.id AND io.source IN ('dns_a', 'dns_aaaa') AND io."ip" = ANY(CAST(${p} AS inet[])))`,
    subnet: (p) => `EXISTS (SELECT 1 FROM ip_observations io WHERE io."assetId" = asset.id AND io.source IN ('dns_a', 'dns_aaaa') AND io."ip" <<= ANY(CAST(${p} AS inet[])))`,
  },
  country: {
    // Assets with at least one DNS IP geolocated in one of the countries (ISO 3166-1 alpha-2).
    any: (p) => `EXISTS (SELECT 1 FROM ip_observations io JOIN ip_geolocations g ON g.ip = io.ip WHERE io."assetId" = asset.id AND io.source IN ('dns_a', 'dns_aaaa') AND g.status = 'RESOLVED' AND g."countryCode" = ANY(CAST(${p} AS text[])))`,
  },
  tech: {
    // Match the full "name:version" string when the value carries a version, else the bare name.
    any: (p) => `EXISTS (SELECT 1 FROM http_response_technologies hrt WHERE hrt."httpResponseId" = latest_http_response.id AND (hrt.name = ANY(${p}) OR (hrt.name || ':' || hrt.version) = ANY(${p})))`,
    like: (p) => `EXISTS (SELECT 1 FROM http_response_technologies hrt WHERE hrt."httpResponseId" = latest_http_response.id AND hrt.name ILIKE ${p})`,
  },
  url: {
    any: (p) => `EXISTS (SELECT 1 FROM discovered_urls du WHERE du."assetServiceId" = asset_service.id AND du.url = ANY(${p}))`,
    like: (p) => `EXISTS (SELECT 1 FROM discovered_urls du WHERE du."assetServiceId" = asset_service.id AND du.url ILIKE ${p})`,
  },
  statusCode: {
    any: (p) => `EXISTS (SELECT 1 FROM http_status_codes hsc WHERE hsc."httpResponseId" = latest_http_response.id AND hsc."statusCode" = ANY(${p}))`,
  },
  tlsHost: {
    any: (p) => `EXISTS (SELECT 1 FROM tls_certificates tc WHERE tc."httpResponseId" = latest_http_response.id AND tc."host" = ANY(${p}))`,
    like: (p) => `EXISTS (SELECT 1 FROM tls_certificates tc WHERE tc."httpResponseId" = latest_http_response.id AND tc."host" ILIKE ${p})`,
  },
  tag: {
    any: (p) => `EXISTS (SELECT 1 FROM asset_services_tags ast WHERE ast."assetServiceId" = asset_service.id AND ast.tag = ANY(${p}))`,
    like: (p) => `EXISTS (SELECT 1 FROM asset_services_tags ast WHERE ast."assetServiceId" = asset_service.id AND ast.tag ILIKE ${p})`,
  },
  project: {
    any: (p) => `EXISTS (SELECT 1 FROM project_assets pa WHERE pa."assetId" = asset.id AND pa."projectId" = ANY(CAST(${p} AS uuid[])))`,
  },
  // `true` keeps hosts with at least one service, `false` the hosts without.
  hasServices: {
    any: (p) => `EXISTS (SELECT 1 FROM asset_services hs WHERE hs."assetId" = asset.id) = ('true' = ANY(${p}))`,
  },
};

const schemaFor = (scope: NewRowsScope) =>
  Object.fromEntries(
    (Object.keys(OPS) as AssetFilterField[]).map((f) => [
      f,
      { ops: OPS[f], check: CHECKS[f], ...(f === 'isNew' ? isNewSql(scope) : FIELD_SQL[f]) },
    ]),
  ) as FilterSchema<AssetFilterField>;
const SCHEMAS: Record<NewRowsScope, FilterSchema<AssetFilterField>> = {
  service: schemaFor('service'),
  asset: schemaFor('asset'),
  url: schemaFor('url'),
};

export const ASSET_FILTER_SCHEMA = SCHEMAS.service;

export const validateAssetFilter = (input: unknown) => validateFilter(ASSET_FILTER_SCHEMA, input);
export const IsAssetFilter = () => IsFilterTree(ASSET_FILTER_SCHEMA);
export const compileAssetFilter = (
  filter: AssetFilter,
  prefix: string,
  scope: NewRowsScope = 'service',
) => compileFilter(SCHEMAS[scope], filter, prefix);

/**
 * The country conditions the IP tab also applies to the IP rows themselves:
 * the `eq` / `in` conditions directly under an AND root. One code list per
 * condition, ANDed by the caller, so contradicting conditions (`US` and `DE`)
 * stay distinguishable from "no restriction" (an empty result). `neq` /
 * `notIn`, conditions inside groups and an OR root keep asset-level
 * semantics only (the `country` field SQL).
 */
export function countryRowFilter(filter: AssetFilter | undefined): string[][] {
  if (filter?.logic !== 'and') return [];
  const groups: string[][] = [];
  for (const item of filter.items) {
    if ('conditions' in item || item.field !== 'country') continue;
    if (item.op !== 'eq' && item.op !== 'in') continue;
    groups.push(Array.isArray(item.value) ? item.value : [item.value]);
  }
  return groups;
}

const LEGACY_KEYS = {
  hosts: 'host',
  ports: 'port',
  ipAddresses: 'ip',
  techs: 'tech',
  urls: 'url',
  statusCodes: 'statusCode',
  tlsHosts: 'tlsHost',
} as const satisfies Record<string, AssetFilterField>;

export function legacyParamsToFilter(
  q: Partial<Record<keyof typeof LEGACY_KEYS, string[]>> & { isNew?: boolean },
): AssetFilter | undefined {
  const items: AssetFilterCondition[] = Object.entries(LEGACY_KEYS)
    .filter(([key]) => q[key as keyof typeof LEGACY_KEYS]?.length)
    .map(([key, field]) => ({ field, op: 'in' as const, value: q[key as keyof typeof LEGACY_KEYS]! }));
  // `?isNew=true` (notification links, API clients) is the same condition the
  // filter builder writes.
  if (q.isNew) items.push({ field: 'isNew', op: 'eq', value: 'true' });
  return items.length ? { logic: 'and', items } : undefined;
}
