// Field registry for the `q` language: pure data + lookup helpers, no React.
// A FieldConfig describes one filterable field of the filter tree and how users spell it in `q`.
import { HEAVY_VALUES_PER_UNIT, LIST_OPS, type FilterCondition, type FilterFieldConfig, type FilterOp, type FilterSuggestion } from '../filter-builder/filter-model';

export type FieldType = 'text' | 'enum' | 'number' | 'date' | 'boolean' | 'ip' | 'uuid';

/** Hook-free description of where suggestions come from; the UI layer resolves it. */
export type SuggestSource = { kind: 'static'; values: readonly string[] } | { kind: 'remote'; id: string };

/** `is:<name>` shortcut for a field. `value` is the value it selects (default 'true'). */
export interface IsFlag {
  name: string;
  value?: string;
}

export interface FieldConfig {
  /** Field name in the filter tree (what the API receives). */
  key: string;
  /** What users type, lower case, [a-z0-9_-] (e.g. 'status-code', 'discovered-by'). */
  qualifier: string;
  aliases?: readonly string[];
  type: FieldType;
  /** Ops the API accepts for this field. The parser rejects syntax that maps to anything else. */
  operators: readonly FilterOp[];
  /** Canonical values for type 'enum'. Matching is case-insensitive; the canonical spelling is emitted. */
  enumValues?: readonly string[];
  /** True when `has:` / `no:` (exists / missing) is supported. */
  nullable: boolean;
  /**
   * Costs more than an indexed lookup on the server (a correlated subquery, a leading-wildcard ILIKE, a computed
   * state): `true` for every op (exists / missing included), or the list of ops that are. A filter may hold at most
   * FILTER_LIMITS.heavy of them. Mirrors core-api FilterFieldSpec.heavy; keep it identical to the module's schema.
   */
  heavy?: boolean | readonly FilterOp[];
  /** Lower-case values of type 'text' (host, technology). Off by default. */
  lowercase?: boolean;
  /** `is:` shortcuts. Boolean fields round-trip as `is:x` / `-is:x`; enum fields stay `field:value`. */
  isFlags?: readonly IsFlag[];
  /** Extra validation after syntax and type checks. Return an error message or null. */
  validate?: (value: string, op: FilterOp) => string | null;
  suggest?: SuggestSource;
  /** i18n key of the field label. */
  labelKey: string;
}

/** Whether a condition on `field` with `op` is an expensive one. Mirrors core-api isHeavyCondition. */
export const isHeavyCondition = (field: FieldConfig | undefined, op: FilterOp): boolean =>
  !!field && (typeof field.heavy === 'object' ? field.heavy.includes(op) : field.heavy === true);

/**
 * What a condition counts against FILTER_LIMITS.heavy. Mirrors core-api heavyWeight: 0 when it is cheap, else
 * 1 + floor(distinct values / HEAVY_VALUES_PER_UNIT) for a list op (in / notIn / inSubnet), else 1. One condition
 * can therefore carry at most 23 distinct values (1 + 5 = 6).
 */
export const heavyWeight = (field: FieldConfig | undefined, condition: Pick<FilterCondition, 'op' | 'value'>): number => {
  if (!isHeavyCondition(field, condition.op)) return 0;
  if (!LIST_OPS.has(condition.op) || !Array.isArray(condition.value)) return 1;
  return 1 + Math.floor(new Set(condition.value).size / HEAVY_VALUES_PER_UNIT);
};

/** The summed weight of `conditions`; a condition on an unknown field weighs nothing. */
export const totalHeavyWeight = (conditions: readonly FilterCondition[], fields: readonly FieldConfig[]): number =>
  conditions.reduce((sum, c) => sum + heavyWeight(findFieldByKey(fields, c.field), c), 0);

/** Qualifiers with a built-in meaning; no field may use them. */
export const RESERVED_QUALIFIERS: readonly string[] = ['has', 'no', 'is'];

export interface FieldIndex {
  byQualifier: Map<string, FieldConfig>;
  byKey: Map<string, FieldConfig>;
  flags: Map<string, { field: FieldConfig; flag: IsFlag }>;
  enums: Map<FieldConfig, Map<string, string>>;
  /** Names offered by "did you mean" for an unknown qualifier. */
  qualifierNames: string[];
  flagNames: string[];
}

// Maps (never plain objects) so keys such as "__proto__" or "constructor" are ordinary misses.
const cache = new WeakMap<readonly FieldConfig[], FieldIndex>();

export function indexFields(fields: readonly FieldConfig[]): FieldIndex {
  const hit = cache.get(fields);
  if (hit) return hit;
  const index: FieldIndex = {
    byQualifier: new Map(),
    byKey: new Map(),
    flags: new Map(),
    enums: new Map(),
    qualifierNames: [...RESERVED_QUALIFIERS],
    flagNames: [],
  };
  for (const field of fields) {
    if (!index.byKey.has(field.key)) index.byKey.set(field.key, field);
    for (const name of [field.qualifier, ...(field.aliases ?? [])]) {
      const lower = name.toLowerCase();
      if (!index.byQualifier.has(lower)) {
        index.byQualifier.set(lower, field);
        index.qualifierNames.push(lower);
      }
    }
    for (const flag of field.isFlags ?? []) {
      const lower = flag.name.toLowerCase();
      if (!index.flags.has(lower)) {
        index.flags.set(lower, { field, flag });
        index.flagNames.push(lower);
      }
    }
    if (field.enumValues) index.enums.set(field, new Map(field.enumValues.map((v) => [v.toLowerCase(), v])));
  }
  cache.set(fields, index);
  return index;
}

export const findFieldByKey = (fields: readonly FieldConfig[], key: string): FieldConfig | undefined =>
  indexFields(fields).byKey.get(key);

export const findFieldByQualifier = (fields: readonly FieldConfig[], qualifier: string): FieldConfig | undefined =>
  indexFields(fields).byQualifier.get(qualifier.toLowerCase());

/** Case-insensitive enum lookup; returns the canonical spelling or undefined. */
export function canonicalEnumValue(fields: readonly FieldConfig[], field: FieldConfig, value: string): string | undefined {
  return indexFields(fields).enums.get(field)?.get(value.toLowerCase());
}

const QUALIFIER_SHAPE = /^[a-z][a-z0-9_-]*$/;

/** Returns human-readable problems with a registry (empty array = fine). Used by registry tests. */
export function validateRegistry(fields: readonly FieldConfig[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const flagSeen = new Map<string, string>();
  for (const field of fields) {
    for (const name of [field.qualifier, ...(field.aliases ?? [])]) {
      if (!QUALIFIER_SHAPE.test(name)) problems.push(`${field.key}: qualifier "${name}" must match ${QUALIFIER_SHAPE}`);
      if (RESERVED_QUALIFIERS.includes(name)) problems.push(`${field.key}: qualifier "${name}" is reserved`);
      const owner = seen.get(name);
      if (owner !== undefined) problems.push(`${field.key}: qualifier "${name}" is already used by ${owner}`);
      else seen.set(name, field.key);
    }
    if (field.type === 'enum' && !field.enumValues?.length) problems.push(`${field.key}: enum field needs enumValues`);
    if (field.operators.length === 0) problems.push(`${field.key}: no operators`);
    for (const flag of field.isFlags ?? []) {
      if (!QUALIFIER_SHAPE.test(flag.name)) problems.push(`${field.key}: is-flag "${flag.name}" must match ${QUALIFIER_SHAPE}`);
      if (field.type !== 'boolean' && field.type !== 'enum') problems.push(`${field.key}: is-flag needs a boolean or enum field`);
      const owner = flagSeen.get(flag.name);
      if (owner !== undefined) problems.push(`${field.key}: is-flag "${flag.name}" is already used by ${owner}`);
      else flagSeen.set(flag.name, field.key);
    }
  }
  return problems;
}

/** Adapts a FieldConfig to the filter-builder dialog's field config. */
export function toBuilderField(
  field: FieldConfig,
  label: string,
  useSuggestions: FilterFieldConfig['useSuggestions'],
): FilterFieldConfig {
  return { key: field.key, label, operators: [...field.operators], useSuggestions, validate: field.validate };
}

/** Static suggestions for a field (enum values or a static suggest source), as option rows. */
export function staticSuggestions(field: FieldConfig): FilterSuggestion[] {
  const values = field.suggest?.kind === 'static' ? field.suggest.values : (field.enumValues ?? []);
  return values.map((value) => ({ value, label: value }));
}
