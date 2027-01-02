// Filter registry of the assets page: what users can type in the `q` bar and how it maps to the API's filter tree
// (core-api/src/modules/assets/asset-filter.ts). Pure data: the suggestion hooks live in asset-suggestions.ts.
import type { FieldConfig } from '@/components/filter-bar';
import { plainItemValue, splitTerms } from '@/components/filter-bar/query-edit';
import { t } from '@/lib/i18n-dictionary';

// The query language already checks addresses and CIDR ranges; the server's isIP is authoritative. What it rejects
// and the parser may let through is a zone id (fe80::1%eth0): inet cannot store it and the request would fail.
const hasZoneId = (v: string) => v.includes('%');

// Expensive on the server: a correlated subquery per row, or a leading-wildcard ILIKE (see FieldConfig.heavy).
// Mirrors HEAVY in core-api asset-filter.ts; port and created are plain comparisons.
const LIKE_OPS = ['contains', 'notContains'] as const;
const BOOLEAN_OPS = ['eq'] as const;
const PRESENCE = ['exists', 'missing'] as const;

const key = (name: string) => `assets.filter.${name}`;

/** The services switch is the only field that is not offered on every tab (see assetFilterFieldsFor). */
const HAS_SERVICES: FieldConfig = {
  key: 'hasServices',
  // `has:services` would compile to exists/missing, which the API does not accept for this field; it is a
  // true/false switch, spelled `is:services` / `-is:services` or `services:true|false`.
  qualifier: 'services',
  type: 'boolean',
  operators: BOOLEAN_OPS,
  nullable: false,
  heavy: true,
  isFlags: [{ name: 'services' }],
  labelKey: key('hasServices'),
};

const COMMON_FIELDS: FieldConfig[] = [
  {
    key: 'host',
    qualifier: 'host',
    type: 'text',
    lowercase: true,
    operators: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'],
    nullable: false,
    heavy: LIKE_OPS,
    suggest: { kind: 'remote', id: 'host' },
    labelKey: key('host'),
  },
  {
    key: 'port',
    qualifier: 'port',
    type: 'number',
    operators: ['eq', 'neq', 'in', 'notIn'],
    nullable: false,
    suggest: { kind: 'remote', id: 'port' },
    validate: (v) => (/^\d{1,5}$/.test(v) && Number(v) <= 65535 ? null : t('assets.filter.portInvalid')),
    labelKey: key('port'),
  },
  {
    // `ip:10.0.0.0/8` is a subnet match (inSubnet): the query language switches on the CIDR notation.
    key: 'ip',
    qualifier: 'ip',
    type: 'ip',
    operators: ['eq', 'neq', 'in', 'notIn', 'inSubnet', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'ip' },
    validate: (v, op) => {
      if (!hasZoneId(v)) return null;
      return op === 'inSubnet' ? t('assets.filter.cidrInvalid', { value: v }) : t('assets.filter.ipInvalid', { value: v });
    },
    labelKey: key('ip'),
  },
  {
    // The server only accepts upper-case ISO 3166-1 alpha-2 codes.
    key: 'country',
    qualifier: 'country',
    type: 'text',
    operators: ['eq', 'neq', 'in', 'notIn', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'country' },
    validate: (v) => (/^[A-Z]{2}$/.test(v) ? null : t('assets.filter.countryInvalid')),
    labelKey: key('country'),
  },
  {
    key: 'tech',
    qualifier: 'tech',
    aliases: ['technology'],
    type: 'text',
    operators: ['eq', 'neq', 'contains', 'in', 'notIn', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'tech' },
    labelKey: key('technology'),
  },
  {
    key: 'url',
    qualifier: 'url',
    type: 'text',
    operators: ['eq', 'contains', 'notContains', 'in', 'notIn', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'url' },
    labelKey: key('url'),
  },
  {
    // The page title of the latest HTTP response. No value suggestions: the API has no title list.
    key: 'title',
    qualifier: 'title',
    type: 'text',
    operators: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn', ...PRESENCE],
    nullable: true,
    heavy: LIKE_OPS,
    labelKey: key('title'),
  },
  {
    // The API has no ranges for status codes: 5xx is not expressible.
    key: 'statusCode',
    qualifier: 'status-code',
    aliases: ['status'],
    type: 'number',
    operators: ['eq', 'neq', 'in', 'notIn'],
    nullable: false,
    heavy: true,
    suggest: { kind: 'remote', id: 'statusCode' },
    validate: (v) => (/^\d{3}$/.test(v) ? null : t('assets.filter.statusCodeInvalid')),
    labelKey: key('statusCode'),
  },
  {
    key: 'tlsHost',
    qualifier: 'tls-host',
    aliases: ['tls'],
    type: 'text',
    operators: ['eq', 'neq', 'contains', 'in', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'tlsHost' },
    labelKey: key('tlsHost'),
  },
  {
    key: 'tag',
    qualifier: 'tag',
    type: 'text',
    operators: ['eq', 'neq', 'contains', 'in', 'notIn', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'tag' },
    labelKey: key('tag'),
  },
  {
    // Values are project ids; the suggestions show the names.
    key: 'project',
    qualifier: 'project',
    type: 'uuid',
    operators: ['eq', 'neq', 'in', 'notIn', ...PRESENCE],
    nullable: true,
    heavy: true,
    suggest: { kind: 'remote', id: 'project' },
    labelKey: key('project'),
  },
  {
    // The column depends on the tab (service, host or discovered URL), like the old date range.
    key: 'created',
    qualifier: 'created',
    type: 'date',
    operators: ['gt', 'gte', 'lt', 'lte'],
    nullable: false,
    labelKey: key('date'),
  },
  {
    // What the latest finished scan found; each tab judges its own rows (host, service or URL).
    key: 'isNew',
    qualifier: 'new',
    type: 'boolean',
    operators: BOOLEAN_OPS,
    nullable: false,
    heavy: true,
    isFlags: [{ name: 'new' }],
    labelKey: key('new'),
  },
];

/** Every field of the API, for tests and for trees that mention the services switch. */
export const ASSET_FILTER_FIELDS: readonly FieldConfig[] = [...COMMON_FIELDS, HAS_SERVICES];
/** The fields of every tab except Hosts. Stable references: the hooks key their parse caches on them. */
const BASE_FIELDS: readonly FieldConfig[] = COMMON_FIELDS;

/** True when a query already uses the services switch (`is:services`, `services:false`, either one negated). */
export const usesServicesFilter = (q: string): boolean =>
  splitTerms(q, ASSET_FILTER_FIELDS).some(
    (term) =>
      term.kind === 'field' &&
      (term.owner === `f:${HAS_SERVICES.key}` ||
        (term.owner === 'r:is' && term.items.some((item) => plainItemValue(item.raw)?.toLowerCase() === 'services'))),
  );

/**
 * The fields offered on a tab. The services switch (hosts with or without a discovered service) only means
 * something on Hosts, where it is offered; every other tab lists service rows, for which it is always true.
 * It stays available on any tab while the committed query uses it, so one `q` survives a tab switch intact:
 * switching tabs never drops or rewrites a term, and a link or a preset that carries it keeps working.
 */
export function assetFilterFieldsFor(tab: string, q = ''): readonly FieldConfig[] {
  return tab === 'host' || usesServicesFilter(q) ? ASSET_FILTER_FIELDS : BASE_FIELDS;
}
