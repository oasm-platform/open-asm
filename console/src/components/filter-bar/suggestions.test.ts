import { describe, expect, it } from 'vitest';
import type { TFunction } from '@/lib/i18n-dictionary';
import { applySuggestion, completionContext, qualifierSuggestions, sanitizePastedText, staticValueSuggestions, type CompletionContext } from './suggestions';
import { TEST_FIELDS as F } from './test-fields';

const t: TFunction = (key) => key;
type ValueCtx = Extract<CompletionContext, { kind: 'value' }>;
const valueCtx = (q: string, caret = q.length): ValueCtx => {
  const ctx = completionContext(q, caret, F);
  if (ctx.kind !== 'value') throw new Error(`expected value context, got ${ctx.kind}`);
  return ctx;
};

describe('completionContext', () => {
  it('suggests qualifiers in empty space and after whitespace', () => {
    expect(completionContext('', 0, F)).toEqual({ kind: 'qualifier', prefix: '', start: 0, end: 0 });
    expect(completionContext('status:open ', 12, F)).toEqual({ kind: 'qualifier', prefix: '', start: 12, end: 12 });
  });

  it('completes a bare word as a qualifier and ignores the negation dash', () => {
    expect(completionContext('sev', 3, F)).toEqual({ kind: 'qualifier', prefix: 'sev', start: 0, end: 3 });
    expect(completionContext('-sev', 4, F)).toEqual({ kind: 'qualifier', prefix: 'sev', start: 1, end: 4 });
    expect(completionContext('"quoted', 7, F).kind).toBe('none');
  });

  it('completes the qualifier when the caret is before the colon, replacing the colon too', () => {
    expect(completionContext('sev:high', 2, F)).toEqual({ kind: 'qualifier', prefix: 'se', start: 0, end: 4 });
  });

  it('completes a value after the colon', () => {
    const ctx = valueCtx('severity:hi');
    expect(ctx).toMatchObject({ qualifier: 'severity', prefix: 'hi', operator: '', start: 9, end: 11 });
    expect(ctx.field?.key).toBe('severity');
  });

  it('completes the item under the caret in a list', () => {
    const q = 'severity:high,cr,low';
    expect(valueCtx(q, 16)).toMatchObject({ prefix: 'cr', start: 14, end: 16 });
    expect(valueCtx('severity:high,', 14)).toMatchObject({ prefix: '', start: 14, end: 14 });
  });

  it('separates the operator and strips an opening quote', () => {
    expect(valueCtx('port:>=44')).toMatchObject({ operator: '>=', prefix: '44', start: 7 });
    expect(valueCtx('discovered-by:"ai')).toMatchObject({ prefix: 'ai', operator: '' });
  });

  it('knows has / no / is', () => {
    expect(valueCtx('has:t')).toMatchObject({ reserved: 'has', field: undefined, prefix: 't' });
    expect(valueCtx('is:')).toMatchObject({ reserved: 'is' });
  });

  it('leaves the field undefined for an unknown qualifier', () => {
    expect(valueCtx('nope:x').field).toBeUndefined();
  });
});

describe('qualifierSuggestions', () => {
  it('ranks prefix matches first and matches aliases and labels', () => {
    const ids = qualifierSuggestions('se', F, t).map((s) => s.id);
    expect(ids[0]).toBe('q:severity');
    expect(qualifierSuggestions('sev', F, t).map((s) => s.insert)).toContain('severity:');
  });

  it('offers has:/no:/is: and gives every item an example', () => {
    const all = qualifierSuggestions('', F, t);
    expect(all.map((s) => s.label)).toEqual(expect.arrayContaining(['has:', 'no:']));
    expect(all.every((s) => !!s.example)).toBe(true);
  });
});

describe('staticValueSuggestions', () => {
  it('lists enum values filtered by prefix', () => {
    expect(staticValueSuggestions(valueCtx('severity:c'), F, t).map((s) => s.insert)).toEqual(['critical']);
    expect(staticValueSuggestions(valueCtx('severity:'), F, t)).toHaveLength(5);
  });

  it('quotes values that need it', () => {
    expect(staticValueSuggestions(valueCtx('discovered-by:ai'), F, t).map((s) => s.insert)).toEqual(['"ai agent"']);
  });

  it('suggests nullable fields for has: and flags for is:', () => {
    expect(staticValueSuggestions(valueCtx('has:'), F, t).map((s) => s.label)).toContain('tag');
    expect(staticValueSuggestions(valueCtx('is:'), F, t).map((s) => s.label)).toEqual(expect.arrayContaining(['open', 'new', 'overdue']));
  });

  it('hints operators for numbers (only those the field supports) and presets for dates', () => {
    expect(staticValueSuggestions(valueCtx('status-code:'), F, t).map((s) => s.label)).toEqual(['>=', '<=']);
    expect(staticValueSuggestions(valueCtx('created:'), F, t).every((s) => s.group === 'dates')).toBe(true);
    expect(staticValueSuggestions(valueCtx('created:@to'), F, t).map((s) => s.insert)).toContain('@today-7d');
    expect(staticValueSuggestions(valueCtx('created:2024'), F, t)).toEqual([]);
  });

  it('offers true/false for booleans and nothing for free text or unknown fields', () => {
    expect(staticValueSuggestions(valueCtx('new:t'), F, t).map((s) => s.label)).toEqual(['true']);
    expect(staticValueSuggestions(valueCtx('host:a'), F, t)).toEqual([]);
    expect(staticValueSuggestions(valueCtx('nope:a'), F, t)).toEqual([]);
  });
});

describe('applySuggestion', () => {
  it('replaces the typed qualifier and puts the caret after the colon', () => {
    const ctx = completionContext('foo sev', 7, F);
    if (ctx.kind === 'none') throw new Error('no context');
    expect(applySuggestion('foo sev', ctx, { insert: 'severity:', group: 'qualifiers' })).toEqual({ q: 'foo severity:', caret: 13 });
  });

  it('finishes a value with a space', () => {
    const ctx = valueCtx('severity:hi');
    expect(applySuggestion('severity:hi', ctx, { insert: 'high', group: 'values' })).toEqual({ q: 'severity:high ', caret: 14 });
  });

  it('adds no space inside a list or after an operator', () => {
    const q = 'severity:cr,low';
    expect(applySuggestion(q, valueCtx(q, 11), { insert: 'critical', group: 'values' }).q).toBe('severity:critical,low');
    const n = 'port:';
    expect(applySuggestion(n, valueCtx(n), { insert: '>', group: 'operators' })).toEqual({ q: 'port:>', caret: 6 });
  });

  it('does not double the space before the next term', () => {
    const q = 'severity:hi host:a';
    expect(applySuggestion(q, valueCtx(q, 11), { insert: 'high', group: 'values' }).q).toBe('severity:high host:a');
  });
});

describe('sanitizePastedText', () => {
  // What the server rejects (core-api text-hygiene.ts): control characters but TAB, U+2028/9, U+202A-202E, U+2066-2069, lone surrogates.
  const SERVER_UNSAFE = /(?!\t)[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069\p{Cs}]/u;

  it('turns line breaks into spaces and drops control and bidi characters', () => {
    expect(sanitizePastedText('a:b\nc:d\r\n\te')).toBe('a:b c:d e');
    expect(sanitizePastedText('se\u0001v\u0007erity\u202e:high')).toBe('severity:high');
    expect(sanitizePastedText('plain text')).toBe('plain text');
  });

  it('drops every code unit the server rejects, the bidi isolates and the lone surrogates included', () => {
    for (let c = 0; c <= 0xffff; c++) {
      const ch = String.fromCharCode(c);
      if (!SERVER_UNSAFE.test(ch)) continue;
      expect(SERVER_UNSAFE.test(sanitizePastedText(`a${ch}b`)), `U+${c.toString(16)}`).toBe(false);
    }
    expect(sanitizePastedText('a\u2066b\u2067c\u2068d\u2069e')).toBe('abcde');
    expect(sanitizePastedText('a\ud800b\udfffc')).toBe('abc');
    expect(sanitizePastedText('\ud83d')).toBe('');
    expect(sanitizePastedText('\ude00\ud83d')).toBe('');
  });

  it('keeps what the server accepts: ZWJ, ZWNJ, LRM, RLM, emoji, Vietnamese, CJK', () => {
    for (const text of ['👨\u200d👩\u200d👧', 'می\u200cخواهم', 'a\u200eb\u200f', '\u200bzw\u2060j\ufeff', '😀', '👍🏽', '❤\ufe0f', 'Tiếng Việt', '日本語']) {
      expect(sanitizePastedText(text), JSON.stringify(text)).toBe(text);
    }
  });
});

describe('completionContext quoted values', () => {
  it('leaves the closing quote out of the prefix when the caret is after it, so ranking can match', () => {
    expect(valueCtx('discovered-by:"ai agent"').prefix).toBe('ai agent');
    const ranked = staticValueSuggestions(valueCtx('discovered-by:"ai agent"'), F, t);
    expect(ranked.map((s) => s.label)).toContain('ai agent');
  });

  it('keeps the text before the caret when it sits inside the quotes', () => {
    expect(valueCtx('discovered-by:"ai agent"', 19).prefix).toBe('ai a');
    expect(valueCtx('discovered-by:"ai agent"', 14).prefix).toBe('');
    expect(valueCtx('discovered-by:"ai ag').prefix).toBe('ai ag'); // still open: nothing to drop
  });

  it('unescapes quotes inside the value and drops the closing one only', () => {
    expect(valueCtx('name:"a\\"b"').prefix).toBe('a"b');
    expect(valueCtx('name:"a\\"').prefix).toBe('a"'); // an escaped quote is not a closing one
  });
});
