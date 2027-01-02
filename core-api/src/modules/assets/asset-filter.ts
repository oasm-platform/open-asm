import { isIP, isUUID, registerDecorator } from 'class-validator';
import {
  compileFilter,
  IsFilterTree,
  isIsoDateTime,
  utcDateField,
  validateFilter,
  type FilterCondition,
  type FilterFieldSpec,
  type FilterGroup,
  type FilterLogic,
  type FilterSchema,
  type FilterTree,
  type TreeOp,
} from '@/common/utils/filter-tree';

import { freshRunSql } from './fresh-runs';
import { ASSET_IP_SOURCES_SQL } from './entities/ip-observation.entity';

export { parseFilterParam } from '@/common/utils/filter-tree';

/**
 * The upper bound the legacy `endDate` stands for: a bare date covers the
 * whole day (`2026-01-31` -> `2026-01-31 23:59:59.999`), a date-time is the
 * instant it names. Appending the time to a date-time would build a malformed
 * literal (`2026-01-31T10:00:00Z 23:59:59.999`) that Postgres rejects with a 500.
 */
export const endOfDayBound = (endDate: string): string =>
  /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? `${endDate} 23:59:59.999` : endDate;

export type AssetFilterField =
  | 'host' | 'port' | 'ip' | 'country' | 'tech' | 'url' | 'title' | 'statusCode' | 'tlsHost' | 'tag' | 'project' | 'isNew' | 'hasServices' | 'created';
export type AssetFilterOp = TreeOp;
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

// exists / missing: "has" / "has no" a value (GitHub `has:` / `no:`), only where the absence is a meaningful state.
const PRESENCE = ['exists', 'missing'] as const;
// Costs more than an indexed lookup (see FilterFieldSpec.heavy): every field whose SQL is a correlated EXISTS or the
// `isNew` fresh-run computation, plus the leading-wildcard ILIKE of `host` and `title`. port and created are plain
// comparisons.
const HEAVY: Partial<Record<AssetFilterField, FilterFieldSpec['heavy']>> = {
  host: ['contains', 'notContains'],
  ip: true,
  country: true,
  tech: true,
  url: true,
  title: ['contains', 'notContains'],
  statusCode: true,
  tlsHost: true,
  tag: true,
  project: true,
  isNew: true,
  hasServices: true,
};
const OPS: Record<AssetFilterField, readonly TreeOp[]> = {
  host: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'],
  port: ['eq', 'neq', 'in', 'notIn'],
  ip: ['eq', 'neq', 'in', 'notIn', 'inSubnet', ...PRESENCE],
  country: ['eq', 'neq', 'in', 'notIn', ...PRESENCE],
  tech: ['eq', 'neq', 'contains', 'in', 'notIn', ...PRESENCE],
  url: ['eq', 'contains', 'notContains', 'in', 'notIn', ...PRESENCE],
  title: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn', ...PRESENCE],
  statusCode: ['eq', 'neq', 'in', 'notIn'],
  tlsHost: ['eq', 'neq', 'contains', 'in', ...PRESENCE],
  tag: ['eq', 'neq', 'contains', 'in', 'notIn', ...PRESENCE],
  project: ['eq', 'neq', 'in', 'notIn', ...PRESENCE],
  isNew: ['eq'],
  hasServices: ['eq'],
  created: ['gt', 'gte', 'lt', 'lte'],
};

const CHECKS: Partial<Record<AssetFilterField, FilterFieldSpec['check']>> = {
  ip: (v, op) => (op === 'inSubnet' ? isCidr(v) : isIP(v) && !v.includes('%')), // inet rejects zone ids -> would be a 500
  port: (v) => /^\d{1,5}$/.test(v) && Number(v) <= 65535,
  country: (v) => /^[A-Z]{2}$/.test(v),
  statusCode: (v) => /^\d{3}$/.test(v),
  project: (v) => isUUID(v),
  isNew: (v) => v === 'true' || v === 'false',
  hasServices: (v) => v === 'true' || v === 'false',
  created: (v) => isIsoDateTime(v),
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
/**
 * Which column a list's `created` condition compares, mirroring its legacy
 * startDate/endDate: the service (the default), the host (Hosts tab) or the
 * discovered URL (URLs tab; the URL's own age, as for `isNew`). All three are
 * `timestamp without time zone` columns holding UTC, hence `utcDateField`.
 */
const CREATED_COLUMN: Record<NewRowsScope, string> = {
  service: 'asset_service."createdAt"',
  asset: 'asset."createdAt"',
  url: 'du."createdAt"',
};
// `isNew = true` keeps what the latest finished scan found, `= false` the rest.
const isNewSql = (scope: NewRowsScope): Pick<FilterFieldSpec, 'any'> => ({
  any: (p) =>
    `(${freshRunSql(NEW_ROW_RUN[scope], 'asset."targetId"')}) = ('true' = ANY(${p}))`,
});

const FIELD_SQL: Record<Exclude<AssetFilterField, 'isNew' | 'created'>, Pick<FilterFieldSpec, 'any' | 'like' | 'subnet' | 'present'>> = {
  host: {
    any: (p) => `asset.value = ANY(${p})`,
    like: (p) => `asset.value ILIKE ${p}`,
  },
  port: { any: (p) => `asset_service.port = ANY(${p})` },
  ip: {
    // Asset IPs = its address observations (same sources as the IP tab).
    any: (p) => `EXISTS (SELECT 1 FROM ip_observations io WHERE io."assetId" = asset.id AND io.source IN ${ASSET_IP_SOURCES_SQL} AND io."ip" = ANY(CAST(${p} AS inet[])))`,
    subnet: (p) => `EXISTS (SELECT 1 FROM ip_observations io WHERE io."assetId" = asset.id AND io.source IN ${ASSET_IP_SOURCES_SQL} AND io."ip" <<= ANY(CAST(${p} AS inet[])))`,
    present: () => `EXISTS (SELECT 1 FROM ip_observations io WHERE io."assetId" = asset.id AND io.source IN ${ASSET_IP_SOURCES_SQL})`,
  },
  country: {
    // Assets with at least one asset IP geolocated in one of the countries (ISO 3166-1 alpha-2).
    any: (p) => `EXISTS (SELECT 1 FROM ip_observations io JOIN ip_geolocations g ON g.ip = io.ip WHERE io."assetId" = asset.id AND io.source IN ${ASSET_IP_SOURCES_SQL} AND g.status = 'RESOLVED' AND g."countryCode" = ANY(CAST(${p} AS text[])))`,
    present: () => `EXISTS (SELECT 1 FROM ip_observations io JOIN ip_geolocations g ON g.ip = io.ip WHERE io."assetId" = asset.id AND io.source IN ${ASSET_IP_SOURCES_SQL} AND g.status = 'RESOLVED')`,
  },
  tech: {
    // Match the full "name:version" string when the value carries a version, else the bare name.
    any: (p) => `EXISTS (SELECT 1 FROM http_response_technologies hrt WHERE hrt."httpResponseId" = latest_http_response.id AND (hrt.name = ANY(${p}) OR (hrt.name || ':' || hrt.version) = ANY(${p})))`,
    like: (p) => `EXISTS (SELECT 1 FROM http_response_technologies hrt WHERE hrt."httpResponseId" = latest_http_response.id AND hrt.name ILIKE ${p})`,
    present: () => `EXISTS (SELECT 1 FROM http_response_technologies hrt WHERE hrt."httpResponseId" = latest_http_response.id)`,
  },
  url: {
    any: (p) => `EXISTS (SELECT 1 FROM discovered_urls du WHERE du."assetServiceId" = asset_service.id AND du.url = ANY(${p}))`,
    like: (p) => `EXISTS (SELECT 1 FROM discovered_urls du WHERE du."assetServiceId" = asset_service.id AND du.url ILIKE ${p})`,
    present: () => `EXISTS (SELECT 1 FROM discovered_urls du WHERE du."assetServiceId" = asset_service.id)`,
  },
  // The page title of the latest HTTP response; an empty title counts as none.
  title: {
    any: (p) => `latest_http_response.title = ANY(${p})`,
    like: (p) => `latest_http_response.title ILIKE ${p}`,
    present: () => `latest_http_response.title <> ''`,
  },
  statusCode: {
    any: (p) => `EXISTS (SELECT 1 FROM http_status_codes hsc WHERE hsc."httpResponseId" = latest_http_response.id AND hsc."statusCode" = ANY(${p}))`,
  },
  tlsHost: {
    any: (p) => `EXISTS (SELECT 1 FROM tls_certificates tc WHERE tc."httpResponseId" = latest_http_response.id AND tc."host" = ANY(${p}))`,
    like: (p) => `EXISTS (SELECT 1 FROM tls_certificates tc WHERE tc."httpResponseId" = latest_http_response.id AND tc."host" ILIKE ${p})`,
    present: () => `EXISTS (SELECT 1 FROM tls_certificates tc WHERE tc."httpResponseId" = latest_http_response.id AND tc."host" IS NOT NULL)`,
  },
  tag: {
    any: (p) => `EXISTS (SELECT 1 FROM asset_services_tags ast WHERE ast."assetServiceId" = asset_service.id AND ast.tag = ANY(${p}))`,
    like: (p) => `EXISTS (SELECT 1 FROM asset_services_tags ast WHERE ast."assetServiceId" = asset_service.id AND ast.tag ILIKE ${p})`,
    present: () => `EXISTS (SELECT 1 FROM asset_services_tags ast WHERE ast."assetServiceId" = asset_service.id)`,
  },
  project: {
    any: (p) => `EXISTS (SELECT 1 FROM project_assets pa WHERE pa."assetId" = asset.id AND pa."projectId" = ANY(CAST(${p} AS uuid[])))`,
    present: () => `EXISTS (SELECT 1 FROM project_assets pa WHERE pa."assetId" = asset.id)`,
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
      {
        ops: OPS[f],
        check: CHECKS[f],
        heavy: HEAVY[f],
        ...(f === 'isNew' ? isNewSql(scope) : f === 'created' ? utcDateField(CREATED_COLUMN[scope]) : FIELD_SQL[f]),
      },
    ]),
  ) as FilterSchema<AssetFilterField>;
const SCHEMAS: Record<NewRowsScope, FilterSchema<AssetFilterField>> = {
  service: schemaFor('service'),
  asset: schemaFor('asset'),
  url: schemaFor('url'),
};

export const ASSET_FILTER_SCHEMA = SCHEMAS.service;

export const validateAssetFilter = (input: unknown) => validateFilter(ASSET_FILTER_SCHEMA, input);
// The legacy params stand for conditions of their own: they count against the tree's caps.
export const IsAssetFilter = () =>
  IsFilterTree(ASSET_FILTER_SCHEMA, (request) => legacyConditions(request));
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
    if (item.value === undefined) continue;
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

type LegacyParams = Partial<Record<keyof typeof LEGACY_KEYS, string[]>> & { isNew?: boolean };

/** The conditions the legacy params stand for: one `in` per non-empty array, plus `isNew`. */
export function legacyConditions(q: LegacyParams): AssetFilterCondition[] {
  const items: AssetFilterCondition[] = Object.entries(LEGACY_KEYS).flatMap(([key, field]) => {
    const value = q[key as keyof typeof LEGACY_KEYS];
    return Array.isArray(value) && value.length ? [{ field, op: 'in' as const, value }] : [];
  });
  // `?isNew=true` (notification links, API clients) is the same condition the
  // filter builder writes.
  if (q.isNew) items.push({ field: 'isNew', op: 'eq', value: 'true' });
  return items;
}

export function legacyParamsToFilter(q: LegacyParams): AssetFilter | undefined {
  const items = legacyConditions(q);
  return items.length ? { logic: 'and', items } : undefined;
}

/**
 * Validates one legacy array param (`ports=abc`, `ipAddresses=fe80::1%eth0`)
 * against the same field spec as the filter tree: those params are compiled by
 * the same compiler, so an invalid value would otherwise reach a bad cast.
 * Returns null when valid, else a message naming the param.
 */
export function validateLegacyParam(param: string, value: unknown): string | null {
  if (!Object.prototype.hasOwnProperty.call(LEGACY_KEYS, param)) return null;
  // An empty list is "no restriction", exactly as legacyConditions reads it.
  if (Array.isArray(value) && value.length === 0) return null;
  const field = LEGACY_KEYS[param as keyof typeof LEGACY_KEYS];
  const problem = validateAssetFilter({ logic: 'and', items: [{ field, op: 'in', value }] });
  return problem && `${param}: ${problem.replace(/^items\[0\]\.value/, 'value')}`;
}

/** Decorator for the legacy array params; the tree's cap on them lives on `filter` (IsAssetFilter). */
export function IsLegacyAssetParam(): PropertyDecorator {
  return (target, propertyName) => {
    registerDecorator({
      name: 'isLegacyAssetParam',
      target: target.constructor,
      propertyName: propertyName as string,
      validator: {
        validate: (value: unknown, args) => validateLegacyParam(args!.property, value) === null,
        defaultMessage: (args) => validateLegacyParam(args!.property, args!.value) ?? 'invalid',
      },
    });
  };
}
