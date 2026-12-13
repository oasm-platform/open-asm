// GitHub-style query language (`q`) for the filter tree. Pure TypeScript, no React, never throws.
//
// Syntax (v1)
//   field:value            eq                       field:a,b          in (OR inside one field)
//   -field:value           neq                      -field:a,b         notIn
//   field:"two words"      quoted, escapes \" and \\
//   field:~value           contains (text/ip)       -field:~value      notContains
//   has:field / no:field   exists / missing         -has:f = no:f, -no:f = has:f
//   is:flag                per-field isFlags shortcut (-is:flag = the opposite)
//   field:>5 >=5 <5 <=5    number and date comparisons
//   field:a..b a..* *..b   ranges = two conditions ANDed (gte + lte)
//   field:@today-7d        relative dates (@today|@now, +/-N, unit h d w m y), see relative-dates.ts
//   bare words             free text, returned separately as `text`
// Terms are separated by whitespace and ANDed; a repeated qualifier is another AND.
//
// Date semantics (UTC): a date-only value names the whole day. `>D` means after that day (gte D+1 00:00Z),
// `>=D` gte D 00:00Z, `<D` lt D 00:00Z, `<=D` lte D 23:59:59.999Z, `D` alone is the pair gte D 00:00Z +
// lte D 23:59:59.999Z, and a range a..b is gte start(a) + lte end(b). Full datetimes and @now are instants
// (> is gt, no rounding) and cannot be used bare. @today (and d/w/m/y offsets) are whole days like a date.
//
// The query string is the stored truth. Relative dates stay in the string and are resolved against `now` on
// every parse; callers re-parse when they refetch if `hasRelative` is true. `normalized` keeps relative
// tokens, while serializeQuery (filter -> q) can only see resolved values and writes absolute dates.
// So serializeQuery(parseQuery(s)) equals normalizeQuery(s) for every query without relative dates.
//
// Offsets in errors and tokens are UTF-16 code unit indexes into the original string.
import { FILTER_LIMITS, type Filter, type FilterCondition, type FilterOp } from '../filter-builder/filter-model';
import { heavyWeight, indexFields, type FieldConfig, type FieldIndex } from './field-registry';
import {
  DAY_MS,
  formatDay,
  formatRelativeDate,
  isCanonicalIso,
  isDayGranular,
  isEndOfDayIso,
  isMidnightIso,
  isSafeDate,
  parseAbsoluteDate,
  parseRelativeDate,
  resolveRelativeDate,
} from './relative-dates';

export const QUERY_LIMITS = {
  input: 2000,
  conditions: FILTER_LIMITS.conditions,
  values: FILTER_LIMITS.values,
  length: FILTER_LIMITS.length,
  heavy: FILTER_LIMITS.heavy,
} as const;

/**
 * What the request carries outside the filter tree once the query holds free text, so the page can mirror the
 * server's count: the vulnerabilities list sends the text as `q` (an ILIKE on the name: 1 expensive condition and
 * 1 condition); the assets list sends it as `value`, which the server does not count (0 and 0, the default).
 */
export interface ParseOptions {
  /** Expensive weight the free text adds to the cap when the query has any. Default 0. */
  textHeavy?: number;
  /** Conditions the free text adds to the cap when the query has any. Default 0. */
  textConditions?: number;
  /**
   * Conditions the request adds to the cap whatever the query holds, e.g. the `targetIds` a target's tab sends (the
   * server counts them as one condition). They count as conditions only: nothing expensive. Default 0.
   */
  contextConditions?: number;
}

/** The error of a filter with more expensive conditions than the API accepts (see FieldConfig.heavy). */
export const TOO_MANY_HEAVY_MESSAGE = `Too many expensive conditions (max ${QUERY_LIMITS.heavy}): narrow the query`;

const MAX_ERRORS = 50;

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type TokenKind = 'space' | 'text' | 'negation' | 'qualifier' | 'colon' | 'value' | 'comma';
export interface Token {
  kind: TokenKind;
  start: number;
  end: number;
  raw: string;
}

export type QueryErrorCode =
  | 'unknown-qualifier'
  | 'bad-operator'
  | 'bad-value'
  | 'bad-negation'
  | 'bad-range'
  | 'bad-quote'
  | 'invalid-date'
  | 'missing-value'
  | 'not-nullable'
  | 'too-many-conditions'
  | 'too-many-heavy'
  | 'invalid-advanced'
  | 'too-many-values'
  | 'value-too-long'
  | 'unterminated-quote'
  | 'control-char'
  | 'input-too-long'
  | 'internal';

export interface QueryError {
  start: number;
  end: number;
  code: QueryErrorCode;
  message: string;
  suggestion?: string;
}

export interface ParseResult {
  /** AND filter of every valid term; undefined when there is none. Callers must not send it while errors exist. */
  filter: Filter | undefined;
  /** Bare free-text words joined by single spaces. */
  text: string;
  errors: QueryError[];
  /** True when a valid term used @today / @now: re-parse on refetch so the dates move. */
  hasRelative: boolean;
  /** Canonical spelling of the query (relative dates kept). The input itself when there are errors. */
  normalized: string;
}

export type SerializeFailure = 'or-logic' | 'group' | 'unknown-field' | 'too-many-conditions' | 'not-expressible';
export type SerializeResult = { ok: true; q: string } | { ok: false; reason: SerializeFailure; message: string };

// ---------------------------------------------------------------------------------------------
// Character classes
// ---------------------------------------------------------------------------------------------

/**
 * Control and bidi characters: reported as errors and never part of a value. This is the server's text-hygiene rule
 * (core-api/src/common/utils/text-hygiene.ts) minus what the scanner treats as separators (TAB, line breaks, U+2028/9)
 * and the lone surrogates (see maskLoneSurrogates). Do not widen it to the invisible format characters: ZWJ and ZWNJ
 * belong to emoji sequences and Persian / Indic text, LRM and RLM to Arabic and Hebrew, and the server accepts them all.
 */
export function isControlCode(c: number): boolean {
  return (
    (c < 0x20 && c !== 9 && c !== 10 && c !== 13) ||
    (c >= 0x7f && c <= 0x9f) ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  );
}

/** A line break: outside quotes it separates terms; inside a quoted value it is an error (the server rejects it) and is dropped. */
const isLineBreakCode = (c: number): boolean => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;

/**
 * Replaces each lone surrogate (not valid Unicode, the server rejects it) with NUL, a control character that
 * findControlRuns reports and the scanner treats as a separator. Same length, so every offset stays valid.
 */
function maskLoneSurrogates(src: string): string {
  let out: string[] | undefined;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    let lone = false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = src.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else lone = true;
    } else if (c >= 0xdc00 && c <= 0xdfff) lone = true;
    if (lone) {
      out ??= src.split('');
      out[i] = '\u0000';
    }
  }
  return out ? out.join('') : src;
}

function isSpaceCode(c: number): boolean {
  return (
    c === 0x20 || c === 9 || c === 10 || c === 13 || c === 0xa0 || c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000
  );
}

/** Separates terms: any whitespace or control character. */
const isBreak = (c: number): boolean => isSpaceCode(c) || isControlCode(c);

function isQualifierChar(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 45 || c === 46;
}

// ---------------------------------------------------------------------------------------------
// Scanner: one linear pass shared by tokenize() and parseQuery()
// ---------------------------------------------------------------------------------------------

type Prefix = '' | '~' | '>' | '>=' | '<' | '<=';

interface ScanItem {
  start: number;
  end: number;
  prefix: Prefix;
  quoted: boolean;
  /** Decoded value (prefix removed, quotes and escapes resolved). */
  value: string;
  issue?: 'unterminated' | 'garbage';
}

interface FieldTerm {
  kind: 'field';
  start: number;
  end: number;
  /** Index of the leading '-' or -1. */
  negAt: number;
  qualifier: { start: number; end: number; text: string };
  colonAt: number;
  items: ScanItem[];
  commas: number[];
}
interface TextTerm {
  kind: 'text';
  start: number;
  end: number;
  value: string;
  quoted: boolean;
  issue?: 'unterminated' | 'garbage';
}
type Term = FieldTerm | TextTerm;

function readPrefix(q: string, p: number): Prefix {
  const c = q[p];
  if (c === '>' || c === '<') return q[p + 1] === '=' ? (`${c}=` as Prefix) : c;
  return c === '~' ? '~' : '';
}

function scanQuoted(q: string, p: number, stopAtComma: boolean): { value: string; end: number; closed: boolean; garbage: boolean } {
  const n = q.length;
  let j = p + 1;
  let value = '';
  let closed = false;
  while (j < n) {
    const c = q[j];
    if (c === '\\' && (q[j + 1] === '"' || q[j + 1] === '\\')) {
      value += q[j + 1];
      j += 2;
      continue;
    }
    if (c === '"') {
      closed = true;
      j++;
      break;
    }
    const code = q.charCodeAt(j);
    if (!isControlCode(code) && !isLineBreakCode(code)) value += c;
    j++;
  }
  if (!closed) return { value, end: n, closed: false, garbage: false };
  let garbage = false;
  while (j < n && !isBreak(q.charCodeAt(j)) && !(stopAtComma && q[j] === ',')) {
    garbage = true;
    j++;
  }
  return { value, end: j, closed: true, garbage };
}

function scanItem(q: string, from: number): ScanItem {
  const n = q.length;
  const prefix = readPrefix(q, from);
  const bodyStart = from + prefix.length;
  if (q[bodyStart] === '"') {
    const r = scanQuoted(q, bodyStart, true);
    return { start: from, end: r.end, prefix, quoted: true, value: r.value, issue: !r.closed ? 'unterminated' : r.garbage ? 'garbage' : undefined };
  }
  let p = bodyStart;
  while (p < n && !isBreak(q.charCodeAt(p)) && q[p] !== ',') p++;
  return { start: from, end: p, prefix, quoted: false, value: q.slice(bodyStart, p) };
}

function scanQuery(q: string): Term[] {
  const n = q.length;
  const terms: Term[] = [];
  let i = 0;
  while (i < n) {
    if (isBreak(q.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    const negAt = q[i] === '-' ? i : -1;
    const qualStart = negAt >= 0 ? i + 1 : i;
    let k = qualStart;
    while (k < n && isQualifierChar(q.charCodeAt(k))) k++;
    if (k > qualStart && k < n && q[k] === ':') {
      const items: ScanItem[] = [];
      const commas: number[] = [];
      let p = k + 1;
      for (;;) {
        const item = scanItem(q, p);
        items.push(item);
        p = item.end;
        if (p < n && q[p] === ',') {
          commas.push(p);
          p++;
          continue;
        }
        break;
      }
      terms.push({ kind: 'field', start, end: p, negAt, qualifier: { start: qualStart, end: k, text: q.slice(qualStart, k) }, colonAt: k, items, commas });
      i = p;
      continue;
    }
    if (q[start] === '"') {
      const r = scanQuoted(q, start, false);
      terms.push({ kind: 'text', start, end: r.end, value: r.value, quoted: true, issue: !r.closed ? 'unterminated' : r.garbage ? 'garbage' : undefined });
      i = r.end;
      continue;
    }
    let p = start;
    while (p < n && !isBreak(q.charCodeAt(p))) p++;
    terms.push({ kind: 'text', start, end: p, value: q.slice(start, p), quoted: false });
    i = p;
  }
  return terms;
}

/** Splits the query into contiguous tokens (concatenating every `raw` gives back the input) for highlighting. */
export function tokenize(q: string): Token[] {
  const src = typeof q === 'string' ? q : '';
  const tokens: Token[] = [];
  let pos = 0;
  const push = (kind: TokenKind, start: number, end: number) => {
    if (end > start) tokens.push({ kind, start, end, raw: src.slice(start, end) });
  };
  for (const term of scanQuery(src)) {
    push('space', pos, term.start);
    if (term.kind === 'text') {
      push('text', term.start, term.end);
    } else {
      if (term.negAt >= 0) push('negation', term.negAt, term.negAt + 1);
      push('qualifier', term.qualifier.start, term.qualifier.end);
      push('colon', term.colonAt, term.colonAt + 1);
      term.items.forEach((item, idx) => {
        if (idx > 0) push('comma', term.commas[idx - 1], term.commas[idx - 1] + 1);
        push('value', item.start, item.end);
      });
    }
    pos = term.end;
  }
  push('space', pos, src.length);
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// Suggestions ("did you mean")
// ---------------------------------------------------------------------------------------------

const MAX_SUGGEST_LENGTH = 32;

/** Optimal string alignment distance: insert, delete, substitute and swap of neighbours each cost 1. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prevPrev: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, prevPrev[j - 2] + 1);
      cur[j] = cost;
    }
    prevPrev = prev;
    prev = cur;
  }
  return prev[b.length];
}

function nearest(input: string, candidates: readonly string[]): string | undefined {
  const needle = input.toLowerCase();
  if (needle.length === 0 || needle.length > MAX_SUGGEST_LENGTH) return undefined;
  const threshold = needle.length <= 4 ? 1 : 2;
  let best: string | undefined;
  let bestScore = Infinity;
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const score = needle.length >= 2 && lower.startsWith(needle) ? 0.5 : editDistance(needle, lower.slice(0, MAX_SUGGEST_LENGTH * 2));
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return bestScore <= threshold ? best : undefined;
}

// ---------------------------------------------------------------------------------------------
// Value validation helpers
// ---------------------------------------------------------------------------------------------

const NUMBER_RE = /^-?\d{1,15}(?:\.\d{1,15})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const IPV6_CHARS_RE = /^[0-9a-f:.]+$/i;
const DIGITS_RE = /^\d{1,3}$/;

function isIPv4(s: string): boolean {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => DIGITS_RE.test(p) && Number(p) <= 255 && (p.length === 1 || p[0] !== '0'));
}

function isIPv6(input: string): boolean {
  if (input.length > 45 || !IPV6_CHARS_RE.test(input)) return false;
  let s = input;
  if (s.includes('.')) {
    const lastColon = s.lastIndexOf(':');
    if (lastColon < 0 || !isIPv4(s.slice(lastColon + 1))) return false;
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return false;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (![...head, ...tail].every((g) => HEX_GROUP_RE.test(g))) return false;
  return halves.length === 1 ? head.length === 8 : head.length + tail.length <= 7;
}

const isIpAddress = (s: string): boolean => isIPv4(s) || isIPv6(s);

function isCidr(s: string): boolean {
  const slash = s.indexOf('/');
  if (slash < 0 || s.indexOf('/', slash + 1) >= 0) return false;
  const address = s.slice(0, slash);
  const prefix = s.slice(slash + 1);
  if (!DIGITS_RE.test(prefix)) return false;
  if (isIPv4(address)) return Number(prefix) <= 32;
  return isIPv6(address) && Number(prefix) <= 128;
}

const OP_TEXT: Record<FilterOp, string> = {
  eq: 'matching a single value', neq: 'excluding a value', contains: 'contains (~)', notContains: 'does not contain (-field:~)',
  in: 'a list of values', notIn: 'excluding a list of values', inSubnet: 'subnets (CIDR)',
  gt: 'comparison (>)', gte: 'comparison (>=)', lt: 'comparison (<)', lte: 'comparison (<=)',
  exists: 'has:', missing: 'no:',
};

// ---------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------

interface Override {
  text: string;
  consumes: number;
}

interface Ctx {
  idx: FieldIndex;
  now: Date;
  errors: QueryError[];
  conds: FilterCondition[];
  overrides: Map<FilterCondition, Override>;
  words: string[];
  hasRelative: boolean;
  /** Expensive weight committed so far (the free text's included), see heavyWeight. */
  heavy: number;
  /** Conditions the free text stands for; 0 while the query has none. */
  reservedConditions: number;
}

function addError(ctx: Ctx, error: QueryError): void {
  if (ctx.errors.length < MAX_ERRORS) ctx.errors.push(error);
}

const shown = (s: string): string => (s.length > 40 ? `${s.slice(0, 40)}...` : s);

function collapseWords(value: string): string[] {
  return value.split(/\s+/).filter((w) => w.length > 0);
}

interface DateBound {
  mode: 'day' | 'instant';
  /** Start of the day (mode 'day') or the instant itself. */
  start: Date;
  /** Canonical source text: relative tokens stay relative, absolute ones are normalised. */
  canon: string;
  relative: boolean;
}

function parseDateBound(raw: string, now: Date): DateBound | string {
  if (raw.startsWith('@')) {
    const rel = parseRelativeDate(raw);
    if (!rel) return `Invalid relative date "${shown(raw)}". Use @today or @now with an optional offset such as -7d, +1w or -12h`;
    const at = resolveRelativeDate(rel, now);
    if (!at) return `Relative date "${shown(raw)}" is out of range`;
    return { mode: isDayGranular(rel) ? 'day' : 'instant', start: at, canon: formatRelativeDate(rel), relative: true };
  }
  const abs = parseAbsoluteDate(raw);
  if (!abs) return `Invalid date "${shown(raw)}". Use YYYY-MM-DD, an ISO datetime, or @today-7d`;
  return abs.kind === 'day'
    ? { mode: 'day', start: abs.start, canon: formatDay(abs.start), relative: false }
    : { mode: 'instant', start: abs.at, canon: abs.at.toISOString(), relative: false };
}

const endOf = (b: DateBound): Date => (b.mode === 'day' ? new Date(b.start.getTime() + DAY_MS - 1) : b.start);

function interpretReserved(ctx: Ctx, term: FieldTerm, name: 'has' | 'no' | 'is'): void {
  let failed = false;
  const fail = (start: number, end: number, code: QueryErrorCode, message: string, suggestion?: string) => {
    failed = true;
    addError(ctx, { start, end, code, message, suggestion });
  };
  const negated = term.negAt >= 0;
  const out: FilterCondition[] = [];
  for (const item of term.items) {
    if (item.issue) {
      fail(item.start, item.end, item.issue === 'unterminated' ? 'unterminated-quote' : 'bad-quote', item.issue === 'unterminated' ? 'Unterminated quote' : 'Unexpected text after the closing quote');
      continue;
    }
    if (item.prefix !== '') {
      fail(item.start, item.end, 'bad-operator', `"${name}:" takes a plain name`);
      continue;
    }
    if (item.value === '') {
      fail(Math.max(0, item.start - 1), item.start, 'missing-value', `"${name}:" needs a value`);
      continue;
    }
    const lower = item.value.toLowerCase();
    if (name === 'is') {
      const hit = ctx.idx.flags.get(lower);
      if (!hit) {
        const suggestion = nearest(lower, ctx.idx.flagNames);
        fail(item.start, item.end, 'bad-value', `Unknown flag "${shown(item.value)}" for is:${suggestion ? `. Did you mean "${suggestion}"?` : ''}`, suggestion);
        continue;
      }
      const wanted = hit.flag.value ?? 'true';
      const inverse = wanted === 'true' ? 'false' : 'true';
      const cond: FilterCondition = !negated
        ? { field: hit.field.key, op: 'eq', value: wanted }
        : hit.field.type === 'boolean'
          ? { field: hit.field.key, op: 'eq', value: inverse }
          : { field: hit.field.key, op: 'neq', value: wanted };
      if (!hit.field.operators.includes(cond.op)) fail(item.start, item.end, 'bad-operator', `"${hit.field.qualifier}" does not support is:${lower}`);
      else out.push(cond);
      continue;
    }
    const field = ctx.idx.byQualifier.get(lower);
    if (!field) {
      const suggestion = nearest(lower, ctx.idx.qualifierNames.filter((n) => !['has', 'no', 'is'].includes(n)));
      fail(item.start, item.end, 'unknown-qualifier', `Unknown field "${shown(item.value)}"${suggestion ? `. Did you mean "${suggestion}"?` : ''}`, suggestion);
      continue;
    }
    if (!field.nullable) {
      fail(item.start, item.end, 'not-nullable', `"${field.qualifier}" cannot be used with has: / no:`);
      continue;
    }
    // `nullable` alone decides has:/no: support; it does not need exists/missing in `operators`.
    out.push({ field: field.key, op: (name === 'has') !== negated ? 'exists' : 'missing', value: '' });
  }
  if (name === 'is' && term.items.length > 1 && !failed) fail(term.start, term.end, 'bad-operator', '"is:" takes a single flag');
  if (!failed) commit(ctx, term, out);
}

function commit(ctx: Ctx, term: FieldTerm, conds: FilterCondition[], override?: string): void {
  if (conds.length === 0) return;
  if (ctx.reservedConditions + ctx.conds.length + conds.length > QUERY_LIMITS.conditions) {
    addError(ctx, { start: term.start, end: term.end, code: 'too-many-conditions', message: `Too many conditions (max ${QUERY_LIMITS.conditions})` });
    return;
  }
  const heavy = conds.reduce((sum, c) => sum + heavyWeight(ctx.idx.byKey.get(c.field), c), 0);
  if (ctx.heavy + heavy > QUERY_LIMITS.heavy) {
    addError(ctx, { start: term.start, end: term.end, code: 'too-many-heavy', message: TOO_MANY_HEAVY_MESSAGE });
    return;
  }
  ctx.heavy += heavy;
  if (override !== undefined) ctx.overrides.set(conds[0], { text: override, consumes: conds.length });
  ctx.conds.push(...conds);
}

function interpretFieldTerm(ctx: Ctx, term: FieldTerm, field: FieldConfig): void {
  let failed = false;
  const fail = (start: number, end: number, code: QueryErrorCode, message: string, suggestion?: string) => {
    failed = true;
    addError(ctx, { start, end, code, message, suggestion });
  };
  const qual = field.qualifier;
  const negated = term.negAt >= 0;
  const items = term.items;
  const whole = { start: term.start, end: term.end };

  if (items.length > QUERY_LIMITS.values) {
    fail(items[QUERY_LIMITS.values].start, term.end, 'too-many-values', `Too many values (max ${QUERY_LIMITS.values})`);
    return;
  }
  for (const item of items) {
    if (item.issue === 'unterminated') fail(item.start, item.end, 'unterminated-quote', 'Unterminated quote');
    else if (item.issue === 'garbage') fail(item.start, item.end, 'bad-quote', 'Unexpected text after the closing quote');
  }
  if (failed) return;
  if (items.length === 1 && items[0].value === '' && !items[0].quoted && items[0].prefix === '') {
    fail(term.colonAt, term.colonAt + 1, 'missing-value', `"${qual}:" needs a value`);
    return;
  }
  items.forEach((item, i) => {
    if (i > 0 && item.value === '' && !item.quoted && item.prefix === '') fail(item.start - 1, item.start, 'missing-value', 'Empty value in list');
    else if (i === 0 && items.length > 1 && item.value === '' && !item.quoted && item.prefix === '') fail(term.colonAt, term.colonAt + 1, 'missing-value', 'Empty value in list');
  });
  if (failed) return;

  const allow = (op: FilterOp): boolean => {
    if (field.operators.includes(op)) return true;
    fail(whole.start, whole.end, 'bad-operator', `"${qual}" does not support ${OP_TEXT[op]}`);
    return false;
  };

  // Scalar normalisation per field type. `item` locates the error.
  const normalize = (raw: string, op: FilterOp, item: ScanItem): string | null => {
    if (raw.length > QUERY_LIMITS.length) {
      fail(item.start, item.end, 'value-too-long', `Value is too long (max ${QUERY_LIMITS.length} characters)`);
      return null;
    }
    if (raw === '') {
      fail(item.start, item.end, 'bad-value', 'Value cannot be empty');
      return null;
    }
    let value = raw;
    switch (field.type) {
      case 'enum': {
        const canonical = ctx.idx.enums.get(field)?.get(raw.toLowerCase());
        if (canonical === undefined) {
          const values = field.enumValues ?? [];
          const suggestion = nearest(raw, values);
          fail(item.start, item.end, 'bad-value', `Invalid value "${shown(raw)}" for "${qual}". Expected one of: ${values.slice(0, 10).join(', ')}${values.length > 10 ? ', ...' : ''}`, suggestion);
          return null;
        }
        value = canonical;
        break;
      }
      case 'boolean': {
        const lower = raw.toLowerCase();
        if (lower !== 'true' && lower !== 'false') {
          fail(item.start, item.end, 'bad-value', `"${qual}" expects true or false`);
          return null;
        }
        value = lower;
        break;
      }
      case 'number':
        if (!NUMBER_RE.test(raw)) {
          fail(item.start, item.end, 'bad-value', `"${shown(raw)}" is not a number`);
          return null;
        }
        break;
      case 'uuid':
        if (!UUID_RE.test(raw)) {
          fail(item.start, item.end, 'bad-value', `"${shown(raw)}" is not a valid ID`);
          return null;
        }
        value = raw.toLowerCase();
        break;
      case 'ip': {
        value = raw.toLowerCase();
        const ok = op === 'contains' || op === 'notContains' ? true : op === 'inSubnet' ? isCidr(value) : isIpAddress(value);
        if (!ok) {
          fail(item.start, item.end, 'bad-value', op === 'inSubnet' ? `"${shown(raw)}" is not a valid CIDR range` : `"${shown(raw)}" is not a valid IP address`);
          return null;
        }
        break;
      }
      case 'text':
        if (field.lowercase) value = raw.toLowerCase();
        break;
      case 'date':
        fail(item.start, item.end, 'bad-operator', `"${qual}" is a date: use a comparison (>, <), a range (a..b) or a single day`);
        return null;
    }
    const message = field.validate?.(value, op) ?? null;
    if (message) {
      fail(item.start, item.end, 'bad-value', message);
      return null;
    }
    return value;
  };

  /** An open end of a date range is `*` or nothing: `a..` means `a..*` (numbers keep requiring the `*`). */
  const openEnd = (end: string): string => (end === '' ? '*' : end);
  const isRange = (item: ScanItem) => (field.type === 'number' || field.type === 'date') && !item.quoted && item.prefix === '' && item.value.includes('..');
  const isCompare = (item: ScanItem) => item.prefix === '>' || item.prefix === '>=' || item.prefix === '<' || item.prefix === '<=';
  const comparing = items.some((it) => isCompare(it) || isRange(it));
  const containing = items.some((it) => it.prefix === '~');

  const finish = (conds: FilterCondition[], override?: string) => {
    if (failed) return;
    for (const c of conds) if (!allow(c.op)) return;
    commit(ctx, term, conds, override);
  };

  // --- comparisons and ranges (number, date) ---
  if (comparing) {
    if (field.type !== 'number' && field.type !== 'date') {
      fail(whole.start, whole.end, 'bad-operator', `"${qual}" does not support comparisons`);
      return;
    }
    if (items.length > 1) {
      fail(whole.start, whole.end, 'bad-operator', 'Comparisons and ranges cannot be combined in a list');
      return;
    }
    if (negated) {
      fail(whole.start, whole.end, 'bad-negation', 'Comparisons and ranges cannot be negated; use the opposite comparison');
      return;
    }
    const item = items[0];
    const opFor = (prefix: Prefix): FilterOp => (prefix === '>' ? 'gt' : prefix === '>=' ? 'gte' : prefix === '<' ? 'lt' : 'lte');

    if (field.type === 'number') {
      if (isRange(item)) {
        const cut = item.value.indexOf('..');
        const lo = item.value.slice(0, cut);
        const hi = item.value.slice(cut + 2);
        if (lo === '*' && hi === '*') {
          fail(item.start, item.end, 'bad-range', 'A range needs at least one end');
          return;
        }
        const conds: FilterCondition[] = [];
        let loValue: string | null = null;
        let hiValue: string | null = null;
        if (lo !== '*') loValue = normalize(lo, 'gte', item);
        if (hi !== '*') hiValue = normalize(hi, 'lte', item);
        if (failed) return;
        if (loValue !== null && hiValue !== null && Number(loValue) > Number(hiValue)) {
          fail(item.start, item.end, 'bad-range', 'The start of the range is greater than its end');
          return;
        }
        if (loValue !== null) conds.push({ field: field.key, op: 'gte', value: loValue });
        if (hiValue !== null) conds.push({ field: field.key, op: 'lte', value: hiValue });
        finish(conds);
        return;
      }
      const value = normalize(item.value, opFor(item.prefix), item);
      if (value !== null) finish([{ field: field.key, op: opFor(item.prefix), value }]);
      return;
    }

    // date
    const bound = (raw: string): DateBound | null => {
      if (raw.length > QUERY_LIMITS.length) {
        fail(item.start, item.end, 'value-too-long', `Value is too long (max ${QUERY_LIMITS.length} characters)`);
        return null;
      }
      const b = parseDateBound(raw, ctx.now);
      if (typeof b === 'string') {
        fail(item.start, item.end, 'invalid-date', b);
        return null;
      }
      return b;
    };
    const iso = (d: Date): string | null => {
      if (isSafeDate(d)) return d.toISOString();
      fail(item.start, item.end, 'invalid-date', 'Date is out of range');
      return null;
    };
    if (isRange(item)) {
      const cut = item.value.indexOf('..');
      const lo = openEnd(item.value.slice(0, cut));
      const hi = openEnd(item.value.slice(cut + 2));
      if (lo === '*' && hi === '*') {
        fail(item.start, item.end, 'bad-range', 'A range needs at least one end');
        return;
      }
      const a = lo === '*' ? null : bound(lo);
      const b = hi === '*' ? null : bound(hi);
      if (failed) return;
      const conds: FilterCondition[] = [];
      if (a) conds.push({ field: field.key, op: 'gte', value: a.start.toISOString() });
      if (b) conds.push({ field: field.key, op: 'lte', value: endOf(b).toISOString() });
      if (a && b && a.start.getTime() > endOf(b).getTime()) {
        fail(item.start, item.end, 'bad-range', 'The start of the range is after its end');
        return;
      }
      const relative = Boolean(a?.relative || b?.relative);
      finish(conds, relative ? `${qual}:${a ? a.canon : '*'}..${b ? b.canon : '*'}` : undefined);
      if (relative && !failed) ctx.hasRelative = true;
      return;
    }
    const b = bound(item.value);
    if (!b) return;
    let cond: FilterCondition | null = null;
    switch (item.prefix) {
      case '>': {
        const v = iso(b.mode === 'day' ? new Date(b.start.getTime() + DAY_MS) : b.start);
        if (v) cond = { field: field.key, op: b.mode === 'day' ? 'gte' : 'gt', value: v };
        break;
      }
      case '>=': {
        const v = iso(b.start);
        if (v) cond = { field: field.key, op: 'gte', value: v };
        break;
      }
      case '<': {
        const v = iso(b.start);
        if (v) cond = { field: field.key, op: 'lt', value: v };
        break;
      }
      default: {
        const v = iso(endOf(b));
        if (v) cond = { field: field.key, op: 'lte', value: v };
      }
    }
    if (!cond) return;
    finish([cond], b.relative ? `${qual}:${item.prefix}${b.canon}` : undefined);
    if (b.relative && !failed) ctx.hasRelative = true;
    return;
  }

  // --- contains ---
  if (containing) {
    if (field.type !== 'text' && field.type !== 'ip') {
      fail(whole.start, whole.end, 'bad-operator', `"${qual}" does not support contains (~)`);
      return;
    }
    if (items.length > 1) {
      fail(whole.start, whole.end, 'bad-operator', 'A contains (~) match takes a single value');
      return;
    }
    const op: FilterOp = negated ? 'notContains' : 'contains';
    const value = normalize(items[0].value, op, items[0]);
    if (value !== null) finish([{ field: field.key, op, value }]);
    return;
  }

  // --- plain values ---
  if (field.type === 'date') {
    if (negated) {
      fail(whole.start, whole.end, 'bad-negation', 'Dates cannot be negated; use a comparison or a range');
      return;
    }
    if (items.length > 1) {
      fail(whole.start, whole.end, 'bad-operator', 'Date fields do not accept a list of values');
      return;
    }
    const item = items[0];
    if (item.value.length > QUERY_LIMITS.length) {
      fail(item.start, item.end, 'value-too-long', `Value is too long (max ${QUERY_LIMITS.length} characters)`);
      return;
    }
    const b = parseDateBound(item.value, ctx.now);
    if (typeof b === 'string') {
      fail(item.start, item.end, 'invalid-date', b);
      return;
    }
    if (b.mode === 'instant') {
      fail(item.start, item.end, 'bad-operator', 'A point in time needs a comparison (>, <) or a range (a..b); a bare date names a whole day');
      return;
    }
    finish(
      [
        { field: field.key, op: 'gte', value: b.start.toISOString() },
        { field: field.key, op: 'lte', value: endOf(b).toISOString() },
      ],
      b.relative ? `${qual}:${b.canon}` : undefined,
    );
    if (b.relative && !failed) ctx.hasRelative = true;
    return;
  }

  if (field.type === 'ip') {
    const cidrs = items.filter((it) => it.value.includes('/')).length;
    if (cidrs > 0 && cidrs < items.length) {
      fail(whole.start, whole.end, 'bad-value', 'Subnets (CIDR) and single addresses cannot be mixed in one list');
      return;
    }
    if (cidrs > 0) {
      if (negated) {
        fail(whole.start, whole.end, 'bad-negation', 'Subnets (CIDR) cannot be negated');
        return;
      }
      const values = items.map((it) => normalize(it.value, 'inSubnet', it));
      if (!failed) finish([{ field: field.key, op: 'inSubnet', value: values as string[] }]);
      return;
    }
  }

  const op: FilterOp = items.length === 1 ? (negated ? 'neq' : 'eq') : negated ? 'notIn' : 'in';
  const values = items.map((it) => normalize(it.value, op, it));
  if (failed) return;
  finish([{ field: field.key, op, value: items.length === 1 ? (values[0] as string) : (values as string[]) }]);
}

function findControlRuns(src: string): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let i = 0;
  while (i < src.length) {
    if (isControlCode(src.charCodeAt(i))) {
      let j = i + 1;
      while (j < src.length && isControlCode(src.charCodeAt(j))) j++;
      runs.push([i, j]);
      i = j;
    } else i++;
  }
  return runs;
}

/** Runs of line breaks inside quoted spans (a quoted value or phrase): the server rejects them, and nothing there splits them off. */
function findQuotedBreaks(src: string, terms: readonly Term[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const term of terms) {
    if (term.kind === 'text') {
      if (term.quoted) spans.push([term.start, term.end]);
    } else {
      for (const item of term.items) if (item.quoted) spans.push([item.start, item.end]);
    }
  }
  const runs: Array<[number, number]> = [];
  for (const [from, to] of spans) {
    let i = from;
    while (i < to) {
      if (isLineBreakCode(src.charCodeAt(i))) {
        let j = i + 1;
        while (j < to && isLineBreakCode(src.charCodeAt(j))) j++;
        runs.push([i, j]);
        i = j;
      } else i++;
    }
  }
  return runs;
}

/** Whether the query holds free text, decided before any term is read: the server counts it whatever its position. */
const hasFreeText = (terms: readonly Term[]): boolean =>
  terms.some((t) => t.kind === 'text' && t.issue === undefined && (t.quoted ? collapseWords(t.value).length > 0 : t.value !== ''));

function parseUnsafe(input: string, fields: readonly FieldConfig[], now: Date, options: ParseOptions): ParseResult {
  const ctx: Ctx = { idx: indexFields(fields), now, errors: [], conds: [], overrides: new Map(), words: [], hasRelative: false, heavy: 0, reservedConditions: options.contextConditions ?? 0 };
  const src = maskLoneSurrogates(input.length > QUERY_LIMITS.input ? input.slice(0, QUERY_LIMITS.input) : input);
  if (input.length > QUERY_LIMITS.input) {
    addError(ctx, { start: QUERY_LIMITS.input, end: input.length, code: 'input-too-long', message: `Query is too long (max ${QUERY_LIMITS.input} characters)` });
  }
  const terms = scanQuery(src);
  for (const [start, end] of findControlRuns(src)) {
    addError(ctx, { start, end, code: 'control-char', message: 'Control characters are not allowed' });
  }
  for (const [start, end] of findQuotedBreaks(src, terms)) {
    addError(ctx, { start, end, code: 'control-char', message: 'Line breaks are not allowed inside quotes' });
  }
  if (hasFreeText(terms)) {
    ctx.heavy = options.textHeavy ?? 0;
    ctx.reservedConditions += options.textConditions ?? 0;
  }
  let textStart = Infinity;
  let textEnd = 0;
  for (const term of terms) {
    if (term.kind === 'text') {
      if (term.issue === 'unterminated') {
        addError(ctx, { start: term.start, end: term.end, code: 'unterminated-quote', message: 'Unterminated quote' });
      } else if (term.issue === 'garbage') {
        addError(ctx, { start: term.start, end: term.end, code: 'bad-quote', message: 'Unexpected text after the closing quote' });
      } else {
        const words = term.quoted ? collapseWords(term.value) : [term.value];
        if (words.length > 0) {
          textStart = Math.min(textStart, term.start);
          textEnd = Math.max(textEnd, term.end);
        }
        ctx.words.push(...words);
      }
      continue;
    }
    const name = term.qualifier.text.toLowerCase();
    if (name === 'has' || name === 'no' || name === 'is') {
      interpretReserved(ctx, term, name);
      continue;
    }
    const field = ctx.idx.byQualifier.get(name);
    if (!field) {
      const suggestion = nearest(name, ctx.idx.qualifierNames);
      addError(ctx, {
        start: term.qualifier.start,
        end: term.qualifier.end,
        code: 'unknown-qualifier',
        message: `Unknown qualifier "${shown(term.qualifier.text)}"${suggestion ? `. Did you mean "${suggestion}"?` : '. Quote the text to search for it literally'}`,
        suggestion,
      });
      continue;
    }
    interpretFieldTerm(ctx, term, field);
  }

  const text = ctx.words.join(' ');
  // The server caps the whole free text (`q` / `value`), not each word.
  if (text.length > QUERY_LIMITS.length) {
    addError(ctx, { start: textStart, end: textEnd, code: 'value-too-long', message: `Search text is too long (max ${QUERY_LIMITS.length} characters)` });
  }
  const filter: Filter | undefined = ctx.conds.length ? { logic: 'and', items: ctx.conds } : undefined;
  let normalized = input;
  if (ctx.errors.length === 0) {
    normalized = renderParts(ctx.conds, text, ctx.idx, ctx.overrides)?.join(' ') ?? input;
  }
  return { filter, text, errors: ctx.errors, hasRelative: ctx.hasRelative, normalized };
}

/**
 * Parses `q` against the registry. Never throws: any failure becomes an entry in `errors`.
 * Valid terms still produce a partial `filter`; callers must not send it while `errors` is non-empty.
 * Relative dates resolve against `now` (UTC); pass a fixed value in tests.
 * `options` carries what the page's request adds to the caps for free text (see ParseOptions).
 */
export function parseQuery(q: string, fields: readonly FieldConfig[], now: Date = new Date(), options: ParseOptions = {}): ParseResult {
  const input = typeof q === 'string' ? q : '';
  try {
    return parseUnsafe(input, fields, now, options);
  } catch {
    return {
      filter: undefined,
      text: '',
      errors: [{ start: 0, end: Math.min(input.length, QUERY_LIMITS.input), code: 'internal', message: 'The query could not be parsed' }],
      hasRelative: false,
      normalized: input,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------------------------

function needsQuote(v: string): boolean {
  if (v === '') return true;
  const first = v[0];
  if (first === '<' || first === '>' || first === '~') return true;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (isBreak(c) || c === 34 /* " */ || c === 92 /* \ */ || c === 44 /* , */) return true;
  }
  return false;
}

/** Quotes a value for use after `field:` only when needed. */
export function quoteValue(v: string): string {
  return needsQuote(v) ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : v;
}

function quoteTextWord(word: string): string {
  return word.includes(':') || word.startsWith('"') || word.includes('"') || word.includes('\\') ? `"${word.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : word;
}

const CMP_SYMBOL: Partial<Record<FilterOp, string>> = { gt: '>', gte: '>=', lt: '<', lte: '<=' };

function renderRange(a: FilterCondition, b: FilterCondition, idx: FieldIndex): string | null {
  if (a.field !== b.field || a.op !== 'gte' || b.op !== 'lte' || typeof a.value !== 'string' || typeof b.value !== 'string') return null;
  const field = idx.byKey.get(a.field);
  if (!field) return null;
  // Only merge a valid range; an inverted pair stays two comparisons so it re-parses to the same conditions.
  if (field.type === 'number') return NUMBER_RE.test(a.value) && NUMBER_RE.test(b.value) && Number(a.value) <= Number(b.value) ? `${field.qualifier}:${a.value}..${b.value}` : null;
  if (field.type !== 'date' || !isCanonicalIso(a.value) || !isCanonicalIso(b.value) || a.value > b.value) return null;
  if (isMidnightIso(a.value) && isEndOfDayIso(b.value) && a.value.slice(0, 10) === b.value.slice(0, 10)) return `${field.qualifier}:${a.value.slice(0, 10)}`;
  const lo = isMidnightIso(a.value) ? a.value.slice(0, 10) : a.value;
  const hi = isEndOfDayIso(b.value) ? b.value.slice(0, 10) : b.value;
  return `${field.qualifier}:${lo}..${hi}`;
}

function renderCondition(c: FilterCondition, idx: FieldIndex): string | null {
  const field = idx.byKey.get(c.field);
  if (!field) return null;
  const q = field.qualifier;
  if (c.op === 'exists' || c.op === 'missing') {
    return field.nullable && c.value === '' ? `${c.op === 'exists' ? 'has' : 'no'}:${q}` : null;
  }
  const scalar = typeof c.value === 'string' ? c.value : null;
  const list = Array.isArray(c.value) && c.value.length > 0 ? c.value : null;
  switch (c.op) {
    case 'eq':
    case 'neq': {
      if (scalar === null || field.type === 'date') return null;
      if (field.type === 'boolean' && field.isFlags) {
        for (const flag of field.isFlags) {
          const wanted = flag.value ?? 'true';
          const inverse = wanted === 'true' ? 'false' : 'true';
          if (c.op === 'eq' && scalar === wanted) return `is:${flag.name}`;
          if (c.op === 'eq' && scalar === inverse) return `-is:${flag.name}`;
        }
      }
      return `${c.op === 'neq' ? '-' : ''}${q}:${quoteValue(scalar)}`;
    }
    case 'in':
    case 'notIn':
    case 'inSubnet':
      if (list === null || field.type === 'date') return null;
      return `${c.op === 'notIn' ? '-' : ''}${q}:${list.map(quoteValue).join(',')}`;
    case 'contains':
    case 'notContains':
      return scalar === null ? null : `${c.op === 'notContains' ? '-' : ''}${q}:~${quoteValue(scalar)}`;
    default: {
      const symbol = CMP_SYMBOL[c.op];
      if (!symbol || scalar === null) return null;
      if (field.type === 'number') return `${q}:${symbol}${scalar}`;
      if (field.type !== 'date' || !isCanonicalIso(scalar)) return null;
      // gt is always an instant; the others use the day form when the value sits on a day boundary.
      const dayForm = (c.op === 'gte' || c.op === 'lt') && isMidnightIso(scalar) ? scalar.slice(0, 10) : c.op === 'lte' && isEndOfDayIso(scalar) ? scalar.slice(0, 10) : scalar;
      return `${q}:${symbol}${dayForm}`;
    }
  }
}

function renderParts(conds: readonly FilterCondition[], text: string, idx: FieldIndex, overrides?: Map<FilterCondition, Override>): string[] | null {
  const parts: string[] = [];
  let i = 0;
  while (i < conds.length) {
    const c = conds[i];
    const override = overrides?.get(c);
    if (override) {
      parts.push(override.text);
      i += override.consumes;
      continue;
    }
    const next = conds[i + 1];
    if (next && !overrides?.has(next)) {
      const merged = renderRange(c, next, idx);
      if (merged) {
        parts.push(merged);
        i += 2;
        continue;
      }
    }
    const one = renderCondition(c, idx);
    if (one === null) return null;
    parts.push(one);
    i++;
  }
  for (const word of collapseWords(text)) parts.push(quoteTextWord(word));
  return parts;
}

const isGroupLike = (i: Filter['items'][number]): i is Extract<Filter['items'][number], { conditions: FilterCondition[] }> => 'conditions' in i;

const fail = (reason: SerializeFailure, message: string): SerializeResult => ({ ok: false, reason, message });
const sameConditions = (a: readonly FilterCondition[], b: readonly FilterCondition[]): boolean =>
  a.length === b.length && a.every((c, i) => c.field === b[i].field && c.op === b[i].op && JSON.stringify(c.value) === JSON.stringify(b[i].value));

/**
 * Filter + free text -> `q`. The result is verified by parsing it back: if that does not reproduce the
 * same conditions the filter is reported as not expressible (so the UI can keep the advanced dialog state
 * instead of silently rewriting the user's filter). OR at the root, OR groups and unknown fields are such cases;
 * AND groups and single-condition groups are flattened.
 */
export function serializeQuery(filter: Filter | undefined, text: string, fields: readonly FieldConfig[], options: ParseOptions = {}): SerializeResult {
  const idx = indexFields(fields);
  const conds: FilterCondition[] = [];
  if (filter) {
    if (filter.logic === 'or' && filter.items.length > 1) return fail('or-logic', 'The filter uses OR at the top level');
    for (const item of filter.items) {
      if (!isGroupLike(item)) conds.push(item);
      else if (item.logic === 'and' || item.conditions.length <= 1) conds.push(...item.conditions);
      else return fail('group', 'The filter contains an OR group');
    }
  }
  if (conds.length > QUERY_LIMITS.conditions) return fail('too-many-conditions', `More than ${QUERY_LIMITS.conditions} conditions`);
  const unknown = conds.find((c) => !idx.byKey.has(c.field));
  if (unknown) return fail('unknown-field', `Unknown field "${shown(unknown.field)}"`);
  const parts = renderParts(conds, text, idx);
  if (parts === null) return fail('not-expressible', 'A condition cannot be written as a query');
  const q = parts.join(' ');
  if (q.length > QUERY_LIMITS.input) return fail('not-expressible', 'The query would be too long');
  const back = parseQuery(q, fields, new Date(0), options);
  if (back.errors.length > 0 || !sameConditions(back.filter?.items.filter((i): i is FilterCondition => !isGroupLike(i)) ?? [], conds) || back.text !== collapseWords(text).join(' ')) {
    return fail('not-expressible', back.errors[0]?.message ?? 'The filter does not survive a round trip through a query');
  }
  return { ok: true, q };
}

/** True when the filter can be written as `q` without losing anything (see serializeQuery). */
export const canSerialize = (filter: Filter | undefined, fields: readonly FieldConfig[], options: ParseOptions = {}): boolean => serializeQuery(filter, '', fields, options).ok;

/**
 * Canonical spelling of a query: qualifiers lower case and canonical, enum values canonical, single spaces,
 * filter terms first and free text last, adjacent gte/lte merged into a range. Relative dates are kept.
 * A query with errors is returned unchanged so user input is never destroyed.
 */
export function normalizeQuery(q: string, fields: readonly FieldConfig[], now: Date = new Date(), options: ParseOptions = {}): string {
  const input = typeof q === 'string' ? q : '';
  const parsed = parseQuery(input, fields, now, options);
  return parsed.errors.length > 0 ? input : parsed.normalized;
}
