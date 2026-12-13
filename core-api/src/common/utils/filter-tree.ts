import { registerDecorator } from 'class-validator';
import { containsLikePattern } from './like-pattern.util';
import { hasUnsafeTextChars } from './text-hygiene';

// Generic JSON filter tree: {"logic","items":[condition | {"logic","conditions":[condition]}]}.
// Each module supplies a FilterSchema (allowed ops, value check and SQL per field).
// FilterOp stays the value-taking ops only: attack-surface-query builds its own op set on it.
export type FilterOp =
  | 'eq' | 'neq' | 'contains' | 'notContains' | 'in' | 'notIn' | 'inSubnet'
  | 'gt' | 'gte' | 'lt' | 'lte';
/** Ops that take no value: "has" / "has no" a value (GitHub `has:` / `no:`). */
export type NullaryOp = 'exists' | 'missing';
export type TreeOp = FilterOp | NullaryOp;
export type FilterLogic = 'and' | 'or';

export interface FilterCondition<F extends string = string> {
  field: F;
  op: TreeOp;
  /** Omitted (or "") for the nullary ops exists/missing; a string, or an array for the list ops, otherwise. */
  value?: string | string[];
}
export interface FilterGroup<F extends string = string> {
  logic: FilterLogic;
  conditions: FilterCondition<F>[];
}
export interface FilterTree<F extends string = string> {
  logic: FilterLogic;
  items: Array<FilterCondition<F> | FilterGroup<F>>;
}

type Fragment = (p: string) => string;
type CmpOp = '>' | '>=' | '<' | '<=';
export interface FilterFieldSpec {
  ops: readonly TreeOp[];
  // Returns false to reject a value; invalid values would otherwise be a 500 (bad casts).
  check?: (v: string, op: TreeOp) => boolean;
  /** "matches any of :p" (p is a text[] param), required when eq/neq/in/notIn is allowed */
  any?: Fragment;
  /** ILIKE :p, required when contains/notContains is allowed */
  like?: Fragment;
  /** inet containment, required when inSubnet is allowed */
  subnet?: Fragment;
  /** numeric or date comparison, required when gt/gte/lt/lte is allowed */
  cmp?: (p: string, op: CmpOp) => string;
  /**
   * "the field has a value" (no params), required when exists/missing is
   * allowed. Must be a definite boolean (COALESCE / EXISTS / IS NOT NULL),
   * never NULL, so `missing` keeps the rows without a value.
   */
  present?: () => string;
  /**
   * Costs more than an indexed lookup (a correlated EXISTS subquery, a
   * leading-wildcard ILIKE, a computed state): `true` for every op, or the
   * list of ops that are. A filter may hold at most FILTER_LIMITS.heavy of them
   * (a list op weighs more with many values, see `heavyWeight`).
   */
  heavy?: boolean | readonly TreeOp[];
}
export type FilterSchema<F extends string> = Record<F, FilterFieldSpec>;

export const LIST_OPS: ReadonlySet<TreeOp> = new Set(['in', 'notIn', 'inSubnet']);
export const NULLARY_OPS: ReadonlySet<TreeOp> = new Set(['exists', 'missing']);
export const FILTER_LIMITS = { conditions: 20, values: 50, length: 255, heavy: 6 } as const;
/** A heavy list condition costs one more heavy unit per this many distinct values (see `heavyWeight`). */
export const HEAVY_VALUES_PER_UNIT = 4;
const CMP: Partial<Record<FilterOp, CmpOp>> = { gt: '>', gte: '>=', lt: '<', lte: '<=' };

const LOGICS = new Set(['and', 'or']);
const TOO_MANY = `filter has more than ${FILTER_LIMITS.conditions} conditions`;
const TOO_HEAVY = `filter has more than ${FILTER_LIMITS.heavy} expensive conditions (subquery lookups and text searches); narrow it`;

/** Whether a condition on this field with this op is one of the expensive ones. */
export const isHeavyCondition = (spec: FilterFieldSpec | undefined, op: TreeOp): boolean =>
  !!spec && (typeof spec.heavy === 'object' ? spec.heavy.includes(op) : spec.heavy === true);

/**
 * What a condition counts against FILTER_LIMITS.heavy: 0 when it is cheap,
 * else 1 + floor(distinct values / HEAVY_VALUES_PER_UNIT) for a list op
 * (in / notIn / inSubnet), because a list probes the subquery once per value,
 * and 1 for every other op. One condition can therefore carry at most 23
 * distinct values (1 + 5 = 6).
 */
export const heavyWeight = (
  spec: FilterFieldSpec | undefined,
  condition: Pick<FilterCondition, 'op' | 'value'>,
): number => {
  if (!isHeavyCondition(spec, condition.op)) return 0;
  if (!LIST_OPS.has(condition.op) || !Array.isArray(condition.value)) return 1;
  return 1 + Math.floor(new Set(condition.value).size / HEAVY_VALUES_PER_UNIT);
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function validateCondition(schema: FilterSchema<string>, c: unknown, path: string): string | null {
  if (!isObject(c)) return `${path} must be an object`;
  const field = c.field as string;
  const op = c.op as TreeOp;
  if (!(typeof field === 'string' && Object.prototype.hasOwnProperty.call(schema, field))) return `${path}.field is not a filterable field`;
  const spec = schema[field];
  if (!spec.ops.includes(op)) return `${path}.op "${String(op)}" is not allowed for ${field}`;
  if (NULLARY_OPS.has(op)) {
    return c.value === undefined || c.value === '' ? null : `${path}.value must be omitted for ${op}`;
  }
  const isList = LIST_OPS.has(op);
  if (isList !== Array.isArray(c.value)) return `${path}.value must be ${isList ? 'an array' : 'a string'}`;
  const values = (isList ? c.value : [c.value]) as unknown[];
  if (values.length === 0) return `${path}.value must not be empty`;
  if (values.length > FILTER_LIMITS.values) return `${path}.value has more than ${FILTER_LIMITS.values} values`;
  for (const v of values) {
    if (typeof v !== 'string' || v.length === 0 || v.length > FILTER_LIMITS.length)
      return `${path}.value entries must be 1-${FILTER_LIMITS.length} character strings`;
    if (v.includes('\u0000')) return `${path}.value must not contain NUL characters`;
    if (hasUnsafeTextChars(v)) return `${path}.value must not contain control or bidirectional-override characters`;
    if (spec.check && !spec.check(v, op)) return `${path}.value "${v}" is not a valid ${op === 'inSubnet' ? 'CIDR' : field}`;
  }
  return null;
}

/**
 * `extra`: conditions the request carries outside the tree (the legacy
 * params), already validated by the caller; they count against the same
 * condition and expensive-condition caps.
 */
export function validateFilter(
  schema: FilterSchema<string>,
  input: unknown,
  extra: readonly FilterCondition[] = [],
): string | null {
  if (!isObject(input) || !LOGICS.has(input.logic as string) || !Array.isArray(input.items))
    return 'filter must be {"logic":"and"|"or","items":[...]}';
  // Every item is at least one condition, so this bounds the work before any entry is looked at.
  if (extra.length + input.items.length > FILTER_LIMITS.conditions) return TOO_MANY;
  let count = extra.length;
  let heavy = extra.reduce((sum, c) => sum + heavyWeight(schema[c.field], c), 0);
  // The legacy params alone may already be over budget (an empty tree adds nothing to look at below).
  if (heavy > FILTER_LIMITS.heavy) return TOO_HEAVY;
  // Called on a condition validateCondition accepted, so field and op are known.
  const check = (c: unknown, path: string): string | null => {
    const err = validateCondition(schema, c, path);
    if (err) return err;
    const condition = c as FilterCondition;
    count++;
    heavy += heavyWeight(schema[condition.field], condition);
    return null;
  };
  for (const [i, item] of input.items.entries()) {
    const path = `items[${i}]`;
    if (isObject(item) && 'conditions' in item) {
      if (!LOGICS.has(item.logic as string) || !Array.isArray(item.conditions) || item.conditions.length === 0)
        return `${path} must be a non-empty {"logic","conditions"} group`;
      if (count + item.conditions.length > FILTER_LIMITS.conditions) return TOO_MANY;
      for (const [j, c] of item.conditions.entries()) {
        if (isObject(c) && 'conditions' in c) return `${path}.conditions[${j}] groups cannot be nested`;
        const err = check(c, `${path}.conditions[${j}]`);
        if (err) return err;
      }
    } else {
      const err = check(item, path);
      if (err) return err;
    }
    if (count > FILTER_LIMITS.conditions) return TOO_MANY;
    if (heavy > FILTER_LIMITS.heavy) return TOO_HEAVY;
  }
  return null;
}

// 2026-01-01 or 2026-01-01T10:20[:30[.123]][Z|+07:00]; a missing zone is read in the session time zone.
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))?)?$/;

/** Strict ISO-8601 date / datetime: right shape AND a real calendar date (Date rolls 2026-02-30 over, so compare back). */
export function isIsoDateTime(v: string): boolean {
  const m = ISO_DATETIME.exec(v);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0', m[6] ?? '0'].map(Number);
  if (year < 1) return false;
  if (m[8] !== undefined && (Number(m[8]) > 14 || Number(m[9]) > 59)) return false;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, 0);
  const roundTrips =
    d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day &&
    d.getUTCHours() === hour && d.getUTCMinutes() === minute && d.getUTCSeconds() === second;
  return roundTrips && !Number.isNaN(Date.parse(v));
}

/** Spec helper for a timestamp column: gt/gte/lt/lte against an ISO-8601 value, bound as a param and cast to timestamptz. */
export const dateField = (col: string): Pick<FilterFieldSpec, 'cmp' | 'check'> => ({
  cmp: (p, op) => `COALESCE(${col} ${op} CAST(${p} AS timestamptz), false)`,
  check: (v) => isIsoDateTime(v),
});

/**
 * Like `dateField`, for a `timestamp without time zone` column that holds UTC
 * wall-clock time. Comparing such a column with a timestamptz converts it
 * through the session TimeZone, so the bound is turned into UTC wall-clock
 * instead: a value with an offset (Z, +07:00) is converted to UTC, a zone-less
 * one (a bare date, a local datetime) is read as UTC. Same result in any
 * session zone, and the same reading as the legacy startDate/endDate strings.
 */
export const utcDateField = (col: string): Pick<FilterFieldSpec, 'cmp' | 'check'> => ({
  cmp: (p, op) =>
    `COALESCE(${col} ${op} CASE WHEN CAST(${p} AS text) ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' ` +
    `THEN (CAST(${p} AS timestamptz) AT TIME ZONE 'UTC') ELSE CAST(${p} AS timestamp) END, false)`,
  check: (v) => isIsoDateTime(v),
});

/** Problems of a schema (an allowed op without the SQL fragment it needs); [] when sound. Run it in each schema's spec. */
export function checkFilterSchema(schema: FilterSchema<string>): string[] {
  const needs: Array<[ops: readonly TreeOp[], key: keyof FilterFieldSpec]> = [
    [['eq', 'neq', 'in', 'notIn'], 'any'],
    [['contains', 'notContains'], 'like'],
    [['inSubnet'], 'subnet'],
    [['gt', 'gte', 'lt', 'lte'], 'cmp'],
    [['exists', 'missing'], 'present'],
  ];
  const problems: string[] = [];
  for (const [field, spec] of Object.entries(schema)) {
    for (const [ops, key] of needs) {
      const op = spec.ops.find((o) => ops.includes(o));
      if (op && !spec[key]) problems.push(`${field}: op "${op}" is allowed but the spec has no "${key}" fragment`);
    }
  }
  return problems;
}

export function parseFilterParam(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** `extra` reads the request's other conditions (the legacy params) off the validated object. */
export function IsFilterTree(
  schema: FilterSchema<string>,
  extra?: (object: object) => readonly FilterCondition[],
): PropertyDecorator {
  return (target, propertyName) => {
    registerDecorator({
      name: 'isFilterTree',
      target: target.constructor,
      propertyName: propertyName as string,
      validator: {
        validate: (value: unknown, args) => validateFilter(schema, value, extra?.(args!.object)) === null,
        defaultMessage: (args) =>
          `filter: ${validateFilter(schema, args?.value, args && extra?.(args.object)) ?? 'invalid'}`,
      },
    });
  };
}

/** Compiles a validated tree to one WHERE fragment; values only ever go into params. */
export function compileFilter<F extends string>(
  schema: FilterSchema<F>,
  filter: FilterTree<F>,
  prefix: string,
): { sql: string; params: Record<string, unknown> } | null {
  const params: Record<string, unknown> = {};
  const compileCondition = ({ field, op, value }: FilterCondition<F>): string => {
    const name = `${prefix}${Object.keys(params).length}`;
    const p = `:${name}`;
    if (!Object.prototype.hasOwnProperty.call(schema, field)) throw new Error(`unknown filter field "${String(field)}"`);
    const sql = schema[field];
    const fragment = <K extends 'any' | 'like' | 'subnet' | 'cmp' | 'present'>(key: K): NonNullable<FilterFieldSpec[K]> => {
      const f = sql[key];
      if (!f) throw new Error(`filter field "${field}" has no "${key}" fragment for op "${op}"`);
      return f;
    };
    // NOT of a NULL is NULL and drops the row: a negated match must be a definite boolean.
    const negate = (frag: string) => `NOT COALESCE((${frag}), false)`;
    switch (op) {
      case 'eq':
      case 'neq':
      case 'in':
      case 'notIn':
        params[name] = Array.isArray(value) ? value : [value];
        return op === 'eq' || op === 'in' ? `(${fragment('any')(p)})` : negate(fragment('any')(p));
      case 'contains':
      case 'notContains':
        params[name] = containsLikePattern(value as string);
        return op === 'contains' ? `(${fragment('like')(p)})` : negate(fragment('like')(p));
      case 'inSubnet':
        params[name] = value;
        return `(${fragment('subnet')(p)})`;
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        params[name] = value;
        return `(${fragment('cmp')(p, CMP[op]!)})`;
      case 'exists':
        return `(${fragment('present')()})`;
      case 'missing':
        return negate(fragment('present')());
    }
  };
  const join = (logic: FilterLogic, parts: string[]) =>
    `(${parts.join(logic === 'or' ? ' OR ' : ' AND ')})`;

  const parts = filter.items.map((item) =>
    'conditions' in item ? join(item.logic, item.conditions.map(compileCondition)) : compileCondition(item),
  );
  return parts.length ? { sql: join(filter.logic, parts), params } : null;
}
