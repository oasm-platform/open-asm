// Token-level edits of a `q` string. Pure, never throws.
//
// Unlike a parse -> modify -> serialize round trip, these keep every other term exactly as typed: relative dates
// (@today-7d) stay relative, free text and not-yet-valid terms survive, and aliases (sev:) are left alone.
// Callers normalise the result (normalizeQuery) when they want the canonical spelling.
import { findFieldByQualifier, RESERVED_QUALIFIERS, type FieldConfig } from './field-registry';
import { quoteValue, tokenize } from './query-language';

export interface QueryTermItem {
  start: number;
  end: number;
  /** As typed: operator prefix and quotes included. */
  raw: string;
}

export interface QueryTerm {
  start: number;
  end: number;
  raw: string;
  kind: 'text' | 'field';
  negated: boolean;
  /** Lower-case qualifier as typed ('' for free text). */
  qualifier: string;
  /** What the qualifier means: `f:<field key>`, `r:has|no|is`, or `u:<name>` for an unknown one. '' for free text. */
  owner: string;
  items: QueryTermItem[];
}

function ownerOf(qualifier: string, fields: readonly FieldConfig[]): string {
  const lower = qualifier.toLowerCase();
  if (RESERVED_QUALIFIERS.includes(lower)) return `r:${lower}`;
  const field = findFieldByQualifier(fields, lower);
  return field ? `f:${field.key}` : `u:${lower}`;
}

/** Splits `q` into whitespace separated terms (free words and `[-]qualifier:v1,v2` terms) with their offsets. */
export function splitTerms(q: string, fields: readonly FieldConfig[]): QueryTerm[] {
  const terms: QueryTerm[] = [];
  let group: ReturnType<typeof tokenize> = [];
  const flush = () => {
    if (group.length === 0) return;
    const start = group[0].start;
    const end = group[group.length - 1].end;
    const raw = q.slice(start, end);
    const qualifierToken = group.find((tok) => tok.kind === 'qualifier');
    if (!qualifierToken) {
      terms.push({ start, end, raw, kind: 'text', negated: false, qualifier: '', owner: '', items: [] });
    } else {
      const qualifier = qualifierToken.raw.toLowerCase();
      terms.push({
        start,
        end,
        raw,
        kind: 'field',
        negated: group[0].kind === 'negation',
        qualifier,
        owner: ownerOf(qualifier, fields),
        items: group.filter((tok) => tok.kind === 'value').map((tok) => ({ start: tok.start, end: tok.end, raw: tok.raw })),
      });
    }
    group = [];
  };
  for (const token of tokenize(q)) {
    if (token.kind === 'space') flush();
    else group.push(token);
  }
  flush();
  return terms;
}

const OPERATOR_PREFIX = /^(?:>=|<=|>|<|~)/;

/** The value of an item without operators, quotes and escapes; null when it carries an operator (> < ~). */
export function plainItemValue(raw: string): string | null {
  if (OPERATOR_PREFIX.test(raw)) return null;
  if (!raw.startsWith('"')) return raw;
  const closed = raw.length > 1 && raw.endsWith('"') && !raw.endsWith('\\"');
  return raw.slice(1, closed ? -1 : undefined).replace(/\\(["\\])/g, '$1');
}

const sameValue = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Item text for a value the caller gives as a plain string: quoted only when it has to be. */
const rawItem = (value: string): string => (/[\s"]/.test(value) ? quoteValue(value) : value);

const join = (parts: readonly string[]): string => parts.filter((p) => p !== '').join(' ');

function isPlainTerm(term: QueryTerm): boolean {
  return term.kind === 'field' && term.items.length > 0 && term.items.every((item) => plainItemValue(item.raw) !== null);
}

/**
 * Whether the terms of a qualifier add up (`has:a has:b`, `is:new is:overdue`) rather than each narrow the result: the
 * built-in qualifiers do. Two terms of a field (`severity:high severity:low`) are an AND, never one list of choices.
 */
const termsAccumulate = (owner: string): boolean => owner.startsWith('r:');

/**
 * Values of the plain (no operator) term of a qualifier, de-duplicated, in order: those of the first plain term for a
 * field (a second term is an AND the checkboxes cannot show), of every term for `has:` / `no:` / `is:`.
 */
export function valuesOf(q: string, fields: readonly FieldConfig[], qualifier: string, negate = false): string[] {
  const owner = ownerOf(qualifier, fields);
  const out: string[] = [];
  for (const term of splitTerms(q, fields)) {
    if (term.owner !== owner || term.negated !== negate || !isPlainTerm(term)) continue;
    for (const item of term.items) {
      const value = plainItemValue(item.raw);
      if (value !== null && !out.some((v) => sameValue(v, value))) out.push(value);
    }
    if (!termsAccumulate(owner)) break;
  }
  return out;
}

/** The raw item text (operator prefix included) of the first single-valued term of a qualifier, as typed. */
export function rawValueOf(q: string, fields: readonly FieldConfig[], qualifier: string, negate = false): string | undefined {
  const owner = ownerOf(qualifier, fields);
  const term = splitTerms(q, fields).find((tm) => tm.owner === owner && tm.negated === negate && tm.items.length === 1);
  return term?.items[0].raw;
}

/**
 * Replaces every `qualifier:` term of the given sign by one term, in the place of the first one (appended when
 * there was none). `value` is query syntax for a string (`>@today-7d`, `high,critical`, `1..5`) and a list of
 * plain values for an array. Undefined removes the qualifier.
 */
export function setQualifierValue(
  q: string,
  fields: readonly FieldConfig[],
  qualifier: string,
  value: string | readonly string[] | undefined,
  negate = false,
): string {
  const owner = ownerOf(qualifier, fields);
  const replacement =
    value === undefined || (Array.isArray(value) && value.length === 0) || value === ''
      ? ''
      : `${negate ? '-' : ''}${qualifier}:${typeof value === 'string' ? rawItem(value) : (value as readonly string[]).map((v) => quoteValue(v)).join(',')}`;
  const out: string[] = [];
  let placed = false;
  for (const term of splitTerms(q, fields)) {
    if (term.kind === 'field' && term.owner === owner && term.negated === negate) {
      if (!placed) {
        out.push(replacement);
        placed = true;
      }
      continue;
    }
    out.push(term.raw);
  }
  if (!placed) out.push(replacement);
  return join(out);
}

/**
 * Adds the value to the plain term of the qualifier, or removes it when it is already selected
 * (`severity:high` + critical -> `severity:high,critical`). A field that repeats (`severity:high severity:low`, an AND)
 * only has its first plain term edited, so the other terms keep their meaning. `is:` flags stay one term each.
 * Adding a value also takes it out of the term of the other sign (`-status:closed` + closed -> `status:closed`): a value
 * is either included or excluded, never both.
 */
export function toggleQualifierValue(
  q: string,
  fields: readonly FieldConfig[],
  qualifier: string,
  value: string,
  negate = false,
): string {
  const toggled = toggleOneSign(q, fields, qualifier, value, negate);
  const adding = !valuesOf(q, fields, qualifier, negate).some((v) => sameValue(v, value));
  const opposite = valuesOf(toggled, fields, qualifier, !negate).some((v) => sameValue(v, value));
  return adding && opposite ? toggleOneSign(toggled, fields, qualifier, value, !negate) : toggled;
}

/** Removes every term of the qualifier, positive and negated (the quick filters' "Clear"). */
export function clearQualifier(q: string, fields: readonly FieldConfig[], qualifier: string): string {
  return setQualifierValue(setQualifierValue(q, fields, qualifier, undefined), fields, qualifier, undefined, true);
}

function toggleOneSign(
  q: string,
  fields: readonly FieldConfig[],
  qualifier: string,
  value: string,
  negate: boolean,
): string {
  const owner = ownerOf(qualifier, fields);
  const terms = splitTerms(q, fields);
  const prefix = negate ? '-' : '';
  const matches = (term: QueryTerm) => term.owner === owner && term.negated === negate && isPlainTerm(term);

  if (owner === 'r:is') {
    const hit = terms.find((term) => matches(term) && term.items.length === 1 && sameValue(plainItemValue(term.items[0].raw) ?? '', value));
    return join(hit ? terms.filter((term) => term !== hit).map((term) => term.raw) : [...terms.map((term) => term.raw), `${prefix}${qualifier}:${rawItem(value)}`]);
  }

  const first = terms.find(matches);
  // Merged for has: / no:, the first term alone for a field.
  const edited = termsAccumulate(owner) ? terms.filter(matches) : first ? [first] : [];
  const current = edited.flatMap((term) => term.items.map((item) => plainItemValue(item.raw) ?? ''));
  const selected = current.some((v) => sameValue(v, value));
  const next = selected ? current.filter((v) => !sameValue(v, value)) : [...current, value];
  const unique = next.filter((v, i) => next.findIndex((w) => sameValue(w, v)) === i);
  const typedQualifier = first?.qualifier ?? qualifier;
  const replacement = unique.length === 0 ? '' : `${prefix}${typedQualifier}:${unique.map((v) => quoteValue(v)).join(',')}`;
  const out: string[] = [];
  let placed = false;
  for (const term of terms) {
    if (edited.includes(term)) {
      if (!placed) {
        out.push(replacement);
        placed = true;
      }
      continue;
    }
    out.push(term.raw);
  }
  if (!placed) out.push(replacement);
  return join(out);
}

/** `q` without its n-th term (see splitTerms). */
export function removeTermAt(q: string, fields: readonly FieldConfig[], index: number): string {
  return join(splitTerms(q, fields).filter((_, i) => i !== index).map((term) => term.raw));
}
