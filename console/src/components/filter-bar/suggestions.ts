// Autocomplete model for the filter bar: where the caret is inside the query and which options fit there.
// Pure (no React); the bar renders the result and fetches remote values itself.
import type { TFunction } from '@/lib/i18n-dictionary';
import type { FilterOp } from '../filter-builder/filter-model';
import { RESERVED_QUALIFIERS, findFieldByQualifier, staticSuggestions, type FieldConfig } from './field-registry';
import { isControlCode, quoteValue, tokenize, type Token } from './query-language';

export type CompletionContext =
  | { kind: 'none' }
  | {
      kind: 'qualifier';
      /** Text typed so far (without a leading '-'). */
      prefix: string;
      /** Range the accepted qualifier replaces; it includes an existing colon. */
      start: number;
      end: number;
    }
  | {
      kind: 'value';
      /** Qualifier as typed, lower case. */
      qualifier: string;
      field: FieldConfig | undefined;
      reserved: 'has' | 'no' | 'is' | undefined;
      /** Value text typed so far, without operator prefix and opening quote. */
      prefix: string;
      /** Operator typed before the value ('>', '>=', '<', '<=', '~' or ''). */
      operator: string;
      /** Range of the item that the accepted option replaces (operator excluded). */
      start: number;
      end: number;
    };

const OPERATOR_PREFIX = /^(?:>=|<=|>|<|~)/;

function groupAt(tokens: Token[], caret: number): Token[] | undefined {
  let group: Token[] = [];
  const hit = (g: Token[]) => g.length > 0 && g[0].start <= caret && caret <= g[g.length - 1].end;
  for (const token of tokens) {
    if (token.kind === 'space') {
      if (hit(group)) return group;
      group = [];
    } else group.push(token);
  }
  return hit(group) ? group : undefined;
}

/** What the caret is completing: a qualifier name, a value of a qualifier, or nothing. */
export function completionContext(q: string, caret: number, fields: readonly FieldConfig[]): CompletionContext {
  const at = Math.max(0, Math.min(caret, q.length));
  const group = groupAt(tokenize(q), at);
  if (!group) return { kind: 'qualifier', prefix: '', start: at, end: at };

  const qualifierToken = group.find((tok) => tok.kind === 'qualifier');
  if (!qualifierToken) {
    // A bare word: a qualifier being typed ('-' marks negation and is not part of the name).
    const word = group[0];
    if (word.raw.startsWith('"')) return { kind: 'none' };
    const skip = word.raw.startsWith('-') ? 1 : 0;
    return { kind: 'qualifier', prefix: q.slice(word.start + skip, at).toLowerCase(), start: word.start + skip, end: word.end };
  }

  const colon = group.find((tok) => tok.kind === 'colon');
  const colonAt = colon?.start ?? qualifierToken.end;
  if (at <= colonAt) {
    return { kind: 'qualifier', prefix: q.slice(qualifierToken.start, Math.min(at, qualifierToken.end)).toLowerCase(), start: qualifierToken.start, end: colon ? colon.end : qualifierToken.end };
  }

  // Segments between the commas after the colon; the caret picks one.
  const groupEnd = group[group.length - 1].end;
  const bounds: Array<[number, number]> = [];
  let from = colonAt + 1;
  for (const tok of group) {
    if (tok.kind === 'comma') {
      bounds.push([from, tok.start]);
      from = tok.end;
    }
  }
  bounds.push([from, groupEnd]);
  const [segStart, segEnd] = bounds.find(([s, e]) => s <= at && at <= e) ?? bounds[bounds.length - 1];
  const segment = q.slice(segStart, segEnd);
  const operator = OPERATOR_PREFIX.exec(segment)?.[0] ?? '';
  const afterOperator = segment.slice(operator.length);
  const quoted = afterOperator.startsWith('"');
  const caretInItem = Math.max(0, at - segStart - operator.length);
  let prefix = afterOperator.slice(quoted ? 1 : 0, caretInItem);
  if (quoted) {
    // A caret after the closing quote has typed the whole value: the quote is not part of it (it would fail every match).
    const closed = afterOperator.length > 1 && afterOperator.endsWith('"') && !afterOperator.endsWith('\\"');
    if (closed && caretInItem >= afterOperator.length) prefix = prefix.slice(0, -1);
    prefix = prefix.replace(/\\(["\\])/g, '$1');
  }
  const qualifier = qualifierToken.raw.toLowerCase();
  const reserved = RESERVED_QUALIFIERS.includes(qualifier) ? (qualifier as 'has' | 'no' | 'is') : undefined;
  return {
    kind: 'value',
    qualifier,
    field: reserved ? undefined : findFieldByQualifier(fields, qualifier),
    reserved,
    prefix,
    operator,
    start: segStart + operator.length,
    end: segEnd,
  };
}

export interface SuggestionItem {
  /** Unique within one list. */
  id: string;
  label: string;
  /** Text that replaces the context range. */
  insert: string;
  group: 'qualifiers' | 'values' | 'operators' | 'dates';
  description?: string;
  /** Muted monospace sample, e.g. `severity:high`. */
  example?: string;
  count?: number;
}

const MAX_ITEMS = 12;
const MAX_QUALIFIERS = 40;

/** Case-insensitive prefix matches first, then substring matches. */
function rank<T>(items: readonly T[], needle: string, texts: (item: T) => string[]): T[] {
  const lower = needle.toLowerCase();
  if (lower === '') return [...items];
  const starts: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const hay = texts(item).map((s) => s.toLowerCase());
    if (hay.some((s) => s.startsWith(lower))) starts.push(item);
    else if (hay.some((s) => s.includes(lower))) contains.push(item);
  }
  return [...starts, ...contains];
}

function exampleValue(field: FieldConfig): string {
  switch (field.type) {
    case 'enum':
      return field.enumValues?.[0] ?? 'value';
    case 'boolean':
      return 'true';
    case 'number':
      return '>10';
    case 'date':
      return '>@today-7d';
    case 'ip':
      return '10.0.0.0/8';
    case 'uuid':
      return '00000000-0000-0000-0000-000000000000';
    default: {
      const first = staticSuggestions(field)[0]?.value;
      return first ? quoteValue(first) : 'text';
    }
  }
}

/** Qualifier options (fields, then has:/no:/is: when something supports them). */
export function qualifierSuggestions(prefix: string, fields: readonly FieldConfig[], t: TFunction): SuggestionItem[] {
  const items: SuggestionItem[] = fields.map((field) => ({
    id: `q:${field.qualifier}`,
    label: `${field.qualifier}:`,
    insert: `${field.qualifier}:`,
    group: 'qualifiers' as const,
    description: t(field.labelKey),
    example: `${field.qualifier}:${exampleValue(field)}`,
  }));
  if (fields.some((f) => f.nullable)) {
    items.push(
      { id: 'q:has', label: 'has:', insert: 'has:', group: 'qualifiers', description: t('components.filterBar.reserved.has'), example: 'has:' + (fields.find((f) => f.nullable)?.qualifier ?? 'field') },
      { id: 'q:no', label: 'no:', insert: 'no:', group: 'qualifiers', description: t('components.filterBar.reserved.no'), example: 'no:' + (fields.find((f) => f.nullable)?.qualifier ?? 'field') },
    );
  }
  const flag = fields.find((f) => f.isFlags?.length)?.isFlags?.[0];
  if (flag) items.push({ id: 'q:is', label: 'is:', insert: 'is:', group: 'qualifiers', description: t('components.filterBar.reserved.is'), example: `is:${flag.name}` });
  const aliasOf = new Map(fields.map((f) => [`q:${f.qualifier}`, f.aliases ?? []]));
  return rank(items, prefix, (item) => [item.label.replace(/:$/, ''), ...(aliasOf.get(item.id) ?? []), item.description ?? '']).slice(0, MAX_QUALIFIERS);
}

const DATE_PRESETS = ['@today', '@today-7d', '@today-30d', '@today-90d'] as const;

/** Options for a value that need no network: enums, flags, has/no names, booleans, operators and date presets. */
export function staticValueSuggestions(ctx: Extract<CompletionContext, { kind: 'value' }>, fields: readonly FieldConfig[], t: TFunction): SuggestionItem[] {
  const { field, reserved, prefix, operator } = ctx;
  const item = (value: string, group: SuggestionItem['group'], description?: string): SuggestionItem => ({
    id: `${group}:${value}`,
    label: value,
    insert: quoteValue(value),
    group,
    description,
  });

  if (reserved === 'is') {
    const flags = fields.flatMap((f) => (f.isFlags ?? []).map((fl) => ({ name: fl.name, label: t(f.labelKey) })));
    return rank(flags, prefix, (f) => [f.name]).slice(0, MAX_ITEMS).map((f) => item(f.name, 'values', f.label));
  }
  if (reserved) {
    const nullable = fields.filter((f) => f.nullable);
    return rank(nullable, prefix, (f) => [f.qualifier, ...(f.aliases ?? [])]).slice(0, MAX_ITEMS).map((f) => item(f.qualifier, 'values', t(f.labelKey)));
  }
  if (!field) return [];

  if (field.type === 'date') {
    if (prefix !== '' && !prefix.startsWith('@')) return [];
    const bases = prefix === '' && operator === '' ? [`>@today-7d`, `@today-7d..@today`, `>=@today-30d`] : DATE_PRESETS;
    return rank(bases, prefix, (b) => [b]).map((b) => ({ id: `dates:${b}`, label: b, insert: b, group: 'dates' as const }));
  }
  if (field.type === 'number' && prefix === '' && operator === '') {
    const operators: Array<[string, FilterOp, string]> = [
      ['>', 'gt', 'components.filterBar.op.gt'],
      ['>=', 'gte', 'components.filterBar.op.gte'],
      ['<', 'lt', 'components.filterBar.op.lt'],
      ['<=', 'lte', 'components.filterBar.op.lte'],
    ];
    return operators
      .filter(([, op]) => field.operators.includes(op))
      .map(([symbol, , key]): SuggestionItem => ({ id: `operators:${symbol}`, label: symbol, insert: symbol, group: 'operators', description: t(key) }));
  }
  if (field.type === 'boolean') return rank(['true', 'false'], prefix, (v) => [v]).map((v) => item(v, 'values'));
  if (field.type === 'enum' || field.suggest?.kind === 'static') {
    return rank(staticSuggestions(field), prefix, (s) => [s.value, s.label]).slice(0, MAX_ITEMS).map((s) => item(s.value, 'values'));
  }
  return [];
}

// Newlines and tabs become spaces; the control and bidi characters and the lone surrogates the parser (and the server)
// rejects are dropped. ZWJ, ZWNJ, LRM, RLM and the other format characters stay: removing them would change emoji and
// Persian / Arabic / Indic text the server accepts.
const PASTE_SPACE = /[\t\r\n\u2028\u2029]+/g;

/** Iterating a string by code point yields a lone surrogate as a single unit in the surrogate range. */
const isLoneSurrogate = (cp: number): boolean => cp >= 0xd800 && cp <= 0xdfff;

/** Makes pasted text safe for the one-line query input. */
export function sanitizePastedText(text: string): string {
  let out = '';
  for (const ch of text.replace(PASTE_SPACE, ' ')) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!isControlCode(cp) && !isLoneSurrogate(cp)) out += ch;
  }
  return out;
}

/** Applies an accepted suggestion: new query text and the caret position after it. */
export function applySuggestion(q: string, ctx: Exclude<CompletionContext, { kind: 'none' }>, item: Pick<SuggestionItem, 'insert' | 'group'>): { q: string; caret: number } {
  const after = q.slice(ctx.end);
  // A finished value is followed by a space so the next term can start. A qualifier ends in a colon and an
  // operator waits for its operand; inside a list (next char is a comma) nothing is added.
  const tail = ctx.kind === 'value' && item.group !== 'operators' && !/^[\s,]/.test(after) ? ' ' : '';
  return { q: q.slice(0, ctx.start) + item.insert + tail + after, caret: ctx.start + item.insert.length + tail.length };
}
