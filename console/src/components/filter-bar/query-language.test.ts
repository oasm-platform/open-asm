import { describe, expect, it } from 'vitest';
import { decodeFilter, encodeFilter, filterError, filterToText, conditionError, updateCondition, type Filter, type FilterCondition } from '../filter-builder/filter-model';
import type { FieldConfig } from './field-registry';
import { TEST_FIELDS as F } from './test-fields';
import { canSerialize, normalizeQuery, parseQuery, QUERY_LIMITS, quoteValue, serializeQuery, tokenize, type ParseOptions } from './query-language';

const NOW = new Date('2026-03-15T10:30:45.123Z');
const parse = (q: string) => parseQuery(q, F, NOW);
const conds = (q: string): FilterCondition[] => {
  const r = parse(q);
  expect(r.errors, q).toEqual([]);
  return (r.filter?.items ?? []) as FilterCondition[];
};
const one = (q: string) => {
  const c = conds(q);
  expect(c, q).toHaveLength(1);
  return c[0];
};
const norm = (q: string) => normalizeQuery(q, F, NOW);
const ser = (filter: Filter | undefined, text = '') => {
  const r = serializeQuery(filter, text, F);
  if (!r.ok) throw new Error(`not serializable: ${r.message}`);
  return r.q;
};

describe('tokenize', () => {
  it('splits into contiguous tokens with offsets', () => {
    const q = '-sev:high,low  login "a b"';
    const tokens = tokenize(q);
    expect(tokens.map((t) => t.raw).join('')).toBe(q);
    expect(tokens.map((t) => [t.kind, t.start, t.end])).toEqual([
      ['negation', 0, 1], ['qualifier', 1, 4], ['colon', 4, 5], ['value', 5, 9], ['comma', 9, 10], ['value', 10, 13],
      ['space', 13, 15], ['text', 15, 20], ['space', 20, 21], ['text', 21, 26],
    ]);
  });
  it('keeps quoted values with spaces and commas as one value token', () => {
    const tokens = tokenize('name:"a, b",c');
    expect(tokens.filter((t) => t.kind === 'value').map((t) => t.raw)).toEqual(['"a, b"', 'c']);
  });
  it('covers every character even for malformed input', () => {
    for (const q of ['', ' ', 'a:', ':b', '"x', 'a:"b', '-', '--a:b', 'a:b"c', 'x:\u0000y', 'http://a.com:80/x', 'a:>=,<']) {
      expect(tokenize(q).map((t) => t.raw).join(''), q).toBe(q);
    }
  });
});

describe('parseQuery: values and operators', () => {
  it('returns nothing for an empty or blank query', () => {
    for (const q of ['', '   ', '\n\t']) expect(parse(q)).toMatchObject({ filter: undefined, text: '', errors: [], hasRelative: false, normalized: '' });
  });
  it('parses eq, in, neq and notIn', () => {
    expect(one('severity:high')).toEqual({ field: 'severity', op: 'eq', value: 'high' });
    expect(one('severity:critical,high')).toEqual({ field: 'severity', op: 'in', value: ['critical', 'high'] });
    expect(one('-severity:info')).toEqual({ field: 'severity', op: 'neq', value: 'info' });
    expect(one('-severity:info,low')).toEqual({ field: 'severity', op: 'notIn', value: ['info', 'low'] });
  });
  it('matches qualifiers, aliases and enum values case-insensitively and emits canonical spellings', () => {
    expect(one('SEV:CRITICAL')).toEqual({ field: 'severity', op: 'eq', value: 'critical' });
    expect(one('Discovered-By:"AI Agent"')).toEqual({ field: 'discoveredBy', op: 'eq', value: 'ai agent' });
  });
  it('parses quoted values with spaces, commas and escapes', () => {
    expect(one('name:"SQL injection"')).toEqual({ field: 'name', op: 'eq', value: 'SQL injection' });
    expect(one('name:"a, b"')).toEqual({ field: 'name', op: 'eq', value: 'a, b' });
    expect(one('name:"say \\"hi\\""')).toEqual({ field: 'name', op: 'eq', value: 'say "hi"' });
    expect(one('name:"back\\\\slash"')).toEqual({ field: 'name', op: 'eq', value: 'back\\slash' });
    expect(one('name:"keeps \\n"')).toEqual({ field: 'name', op: 'eq', value: 'keeps \\n' });
    expect(one('tag:"a b",c')).toEqual({ field: 'tag', op: 'in', value: ['a b', 'c'] });
  });
  it('parses contains and notContains on text fields only', () => {
    expect(one('host:~example')).toEqual({ field: 'host', op: 'contains', value: 'example' });
    expect(one('-name:~"two words"')).toEqual({ field: 'name', op: 'notContains', value: 'two words' });
    expect(parse('severity:~hi').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('host:~a,~b').errors[0]).toMatchObject({ code: 'bad-operator' });
  });
  it('lowercases only fields that ask for it', () => {
    expect(one('host:API.Example.COM')).toEqual({ field: 'host', op: 'eq', value: 'api.example.com' });
    expect(one('name:API.Example.COM')).toEqual({ field: 'name', op: 'eq', value: 'API.Example.COM' });
  });
  it('parses has / no and their negations', () => {
    expect(one('has:cve')).toEqual({ field: 'cve', op: 'exists', value: '' });
    expect(one('no:tag')).toEqual({ field: 'tag', op: 'missing', value: '' });
    expect(one('-has:cve')).toEqual({ field: 'cve', op: 'missing', value: '' });
    expect(one('-no:cve')).toEqual({ field: 'cve', op: 'exists', value: '' });
    expect(conds('has:cve,tag no:port')).toHaveLength(3);
    expect(parse('has:name').errors[0]).toMatchObject({ code: 'not-nullable' });
  });
  it('parses is: flags, boolean and enum', () => {
    expect(one('is:new')).toEqual({ field: 'isNew', op: 'eq', value: 'true' });
    expect(one('-is:new')).toEqual({ field: 'isNew', op: 'eq', value: 'false' });
    expect(one('is:open')).toEqual({ field: 'status', op: 'eq', value: 'open' });
    expect(one('-is:open')).toEqual({ field: 'status', op: 'neq', value: 'open' });
    expect(one('overdue:TRUE')).toEqual({ field: 'overdue', op: 'eq', value: 'true' });
    expect(parse('is:new,overdue').errors[0]).toMatchObject({ code: 'bad-operator' });
  });
  it('parses numbers: single, list, comparisons and ranges', () => {
    expect(one('port:443')).toEqual({ field: 'port', op: 'eq', value: '443' });
    expect(one('port:80,443')).toEqual({ field: 'port', op: 'in', value: ['80', '443'] });
    expect(one('cvss:>=7')).toEqual({ field: 'cvss', op: 'gte', value: '7' });
    expect(one('cvss:>6.5')).toEqual({ field: 'cvss', op: 'gt', value: '6.5' });
    expect(one('cvss:<3')).toEqual({ field: 'cvss', op: 'lt', value: '3' });
    expect(one('cvss:<=3.5')).toEqual({ field: 'cvss', op: 'lte', value: '3.5' });
    expect(conds('port:80..443')).toEqual([{ field: 'port', op: 'gte', value: '80' }, { field: 'port', op: 'lte', value: '443' }]);
    expect(one('cvss:0.5..*')).toEqual({ field: 'cvss', op: 'gte', value: '0.5' });
    expect(one('cvss:*..9')).toEqual({ field: 'cvss', op: 'lte', value: '9' });
    expect(one('cvss:-1')).toEqual({ field: 'cvss', op: 'eq', value: '-1' });
  });
  it('rejects bad numbers, ranges and negated comparisons', () => {
    expect(parse('cvss:abc').errors[0]).toMatchObject({ code: 'bad-value' });
    expect(parse('port:70000').errors[0]).toMatchObject({ code: 'bad-value', message: 'Port must be between 0 and 65535' });
    expect(parse('cvss:*..*').errors[0]).toMatchObject({ code: 'bad-range' });
    expect(parse('cvss:9..1').errors[0]).toMatchObject({ code: 'bad-range' });
    expect(parse('-cvss:>3').errors[0]).toMatchObject({ code: 'bad-negation' });
    expect(parse('cvss:>1,>2').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('cvss:..5').errors[0]).toMatchObject({ code: 'bad-value' });
  });
  it('rejects syntax the field cannot express', () => {
    expect(parse('severity:>3').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('status-code:>3').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('status-code:>=300').errors).toEqual([]);
    expect(parse('url:a,b').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('cve:~x').errors[0]).toMatchObject({ code: 'bad-operator' });
  });
  it('validates uuids and lowercases them', () => {
    const id = '6F9619FF-8B86-D011-B42D-00C04FC964FF';
    expect(one(`target:${id}`)).toEqual({ field: 'target', op: 'eq', value: id.toLowerCase() });
    expect(parse('target:nope').errors[0]).toMatchObject({ code: 'bad-value' });
  });
  it('validates booleans and enums with a suggestion', () => {
    expect(parse('overdue:maybe').errors[0]).toMatchObject({ code: 'bad-value' });
    const err = parse('severity:hihg').errors[0];
    expect(err).toMatchObject({ code: 'bad-value', suggestion: 'high', start: 9, end: 13 });
    expect(err.message).toContain('Expected one of');
  });
});

describe('parseQuery: text and combinations', () => {
  it('returns bare words as text, joined by single spaces', () => {
    expect(parse('login  admin').text).toBe('login admin');
    expect(parse('login severity:high admin')).toMatchObject({ text: 'login admin', errors: [] });
    expect(parse('"two  words" x').text).toBe('two words x');
    expect(parse('-foo').text).toBe('-foo');
    expect(parse('a/b:c').text).toBe('a/b:c');
  });
  it('ANDs terms and repeated qualifiers at the top level', () => {
    const r = parse('severity:high severity:low port:80');
    expect(r.filter).toEqual({
      logic: 'and',
      items: [
        { field: 'severity', op: 'eq', value: 'high' },
        { field: 'severity', op: 'eq', value: 'low' },
        { field: 'port', op: 'eq', value: '80' },
      ],
    });
  });
  it('keeps valid terms when another term is invalid', () => {
    const r = parse('severity:high nope:x port:80');
    expect(r.errors).toHaveLength(1);
    expect(r.filter?.items).toHaveLength(2);
  });
  it('treats colons inside values literally', () => {
    expect(one('url:https://a.com:8443/x?y=1')).toEqual({ field: 'url', op: 'eq', value: 'https://a.com:8443/x?y=1' });
    expect(one('url:"https://a.com:8443/x"')).toEqual({ field: 'url', op: 'eq', value: 'https://a.com:8443/x' });
    expect(one('ip:2001:db8::1')).toEqual({ field: 'ip', op: 'eq', value: '2001:db8::1' });
    expect(one('ip:FE80::1,::1')).toEqual({ field: 'ip', op: 'in', value: ['fe80::1', '::1'] });
    expect(one('ip:::ffff:10.0.0.1')).toEqual({ field: 'ip', op: 'eq', value: '::ffff:10.0.0.1' });
  });
  it('parses CIDR ranges as inSubnet and refuses to mix or negate them', () => {
    expect(one('ip:10.0.0.0/8')).toEqual({ field: 'ip', op: 'inSubnet', value: ['10.0.0.0/8'] });
    expect(one('ip:10.0.0.0/8,192.168.0.0/16')).toEqual({ field: 'ip', op: 'inSubnet', value: ['10.0.0.0/8', '192.168.0.0/16'] });
    expect(one('ip:2001:db8::/32')).toEqual({ field: 'ip', op: 'inSubnet', value: ['2001:db8::/32'] });
    expect(parse('ip:10.0.0.0/8,1.2.3.4').errors[0]).toMatchObject({ code: 'bad-value' });
    expect(parse('-ip:10.0.0.0/8').errors[0]).toMatchObject({ code: 'bad-negation' });
    expect(parse('ip:10.0.0.0/33').errors[0]).toMatchObject({ code: 'bad-value' });
    expect(parse('ip:999.1.1.1').errors[0]).toMatchObject({ code: 'bad-value' });
    expect(parse('ip:1.2.3').errors[0]).toMatchObject({ code: 'bad-value' });
    expect(one('ip:~10.0.')).toEqual({ field: 'ip', op: 'contains', value: '10.0.' });
  });
  it('handles unicode values and text', () => {
    expect(one('name:"Lỗ hổng bảo mật 🔒"')).toEqual({ field: 'name', op: 'eq', value: 'Lỗ hổng bảo mật 🔒' });
    expect(one('tag:café,日本語')).toEqual({ field: 'tag', op: 'in', value: ['café', '日本語'] });
    expect(parse('xin chào').text).toBe('xin chào');
  });
  it('treats non-breaking and ideographic spaces as separators', () => {
    expect(parse('severity:high\u00a0port:80\u3000x')).toMatchObject({ errors: [], text: 'x' });
  });
});

describe('parseQuery: dates', () => {
  const created = (q: string) => conds(q).map((c) => [c.op, c.value]);
  it('treats a date-only value as the whole UTC day', () => {
    expect(created('created:2026-01-01')).toEqual([['gte', '2026-01-01T00:00:00.000Z'], ['lte', '2026-01-01T23:59:59.999Z']]);
  });
  it('maps comparisons on date-only values to day boundaries', () => {
    expect(created('created:>2026-01-01')).toEqual([['gte', '2026-01-02T00:00:00.000Z']]);
    expect(created('created:>=2026-01-01')).toEqual([['gte', '2026-01-01T00:00:00.000Z']]);
    expect(created('created:<2026-01-01')).toEqual([['lt', '2026-01-01T00:00:00.000Z']]);
    expect(created('created:<=2026-01-01')).toEqual([['lte', '2026-01-01T23:59:59.999Z']]);
  });
  it('rolls > over month and year ends', () => {
    expect(created('created:>2026-12-31')).toEqual([['gte', '2027-01-01T00:00:00.000Z']]);
    expect(created('created:>2028-02-28')).toEqual([['gte', '2028-02-29T00:00:00.000Z']]);
  });
  it('builds ranges: start of the first day to the end of the last day', () => {
    expect(created('created:2026-01-01..2026-01-31')).toEqual([['gte', '2026-01-01T00:00:00.000Z'], ['lte', '2026-01-31T23:59:59.999Z']]);
    expect(created('created:2026-01-01..*')).toEqual([['gte', '2026-01-01T00:00:00.000Z']]);
    expect(created('created:*..2026-01-31')).toEqual([['lte', '2026-01-31T23:59:59.999Z']]);
  });
  it('treats an empty side of a range like *', () => {
    expect(created('created:2026-01-01..')).toEqual([['gte', '2026-01-01T00:00:00.000Z']]);
    expect(created('created:..2026-01-31')).toEqual([['lte', '2026-01-31T23:59:59.999Z']]);
    expect(parse('created:..').errors[0]).toMatchObject({ code: 'bad-range' });
    expect(norm('created:2026-01-01..')).toBe('created:>=2026-01-01');
  });
  it('uses instants for full datetimes (no day rounding)', () => {
    expect(created('created:>2026-01-01T10:00:00Z')).toEqual([['gt', '2026-01-01T10:00:00.000Z']]);
    expect(created('created:<=2026-01-01T10:00:00+02:00')).toEqual([['lte', '2026-01-01T08:00:00.000Z']]);
    expect(created('created:2026-01-01T10:00:00Z..2026-01-02')).toEqual([['gte', '2026-01-01T10:00:00.000Z'], ['lte', '2026-01-02T23:59:59.999Z']]);
    expect(parse('created:2026-01-01T10:00:00Z').errors[0]).toMatchObject({ code: 'bad-operator' });
  });
  it('resolves relative dates against now and reports hasRelative', () => {
    expect(created('created:>@today-30d')).toEqual([['gte', '2026-02-14T00:00:00.000Z']]);
    expect(created('created:>=@today-30d')).toEqual([['gte', '2026-02-13T00:00:00.000Z']]);
    expect(created('created:@today')).toEqual([['gte', '2026-03-15T00:00:00.000Z'], ['lte', '2026-03-15T23:59:59.999Z']]);
    expect(created('created:>@now-12h')).toEqual([['gt', '2026-03-14T22:30:45.123Z']]);
    expect(created('created:@today-7d..@today')).toEqual([['gte', '2026-03-08T00:00:00.000Z'], ['lte', '2026-03-15T23:59:59.999Z']]);
    expect(created('created:>=@today+1w')).toEqual([['gte', '2026-03-22T00:00:00.000Z']]);
    expect(parse('created:>@today-7d').hasRelative).toBe(true);
    expect(parse('created:>2026-01-01').hasRelative).toBe(false);
    expect(parse('created:>@today-7d').normalized).toBe('created:>@today-7d');
  });
  it('re-resolves relative dates when now changes', () => {
    const later = parseQuery('created:>=@today-1d', F, new Date('2026-04-01T05:00:00Z'));
    expect((later.filter?.items[0] as FilterCondition).value).toBe('2026-03-31T00:00:00.000Z');
  });
  it('reports invalid dates with positions', () => {
    for (const q of ['created:>2026-02-30', 'created:>@yesterday', 'created:>@today-9999y', 'created:>nope', 'created:2026-13-01..2026-14-01']) {
      expect(parse(q).errors[0], q).toMatchObject({ code: 'invalid-date' });
    }
    expect(parse('created:>2026-02-30').errors[0]).toMatchObject({ start: 8, end: 19 });
    expect(parse('created:2026-02-01..2026-01-01').errors[0]).toMatchObject({ code: 'bad-range' });
    expect(parse('-created:2026-01-01').errors[0]).toMatchObject({ code: 'bad-negation' });
    expect(parse('created:2026-01-01,2026-01-02').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('created:>9999-12-31').errors[0]).toMatchObject({ code: 'invalid-date' });
  });
});

describe('parseQuery: errors', () => {
  it('flags an unknown qualifier with its position and a did-you-mean suggestion', () => {
    const r = parse('severty:high');
    expect(r.errors).toEqual([expect.objectContaining({ code: 'unknown-qualifier', start: 0, end: 7, suggestion: 'severity' })]);
    expect(r.errors[0].message).toContain('Did you mean "severity"');
    expect(r.filter).toBeUndefined();
    expect(parse('port:80 -sevrity:x').errors[0]).toMatchObject({ start: 9, end: 16, suggestion: 'severity' });
    expect(parse('stat:open').errors[0].suggestion).toBe('status');
    expect(parse('hass:cve').errors[0].suggestion).toBe('has');
    expect(parse('zzzzzz:1').errors[0].suggestion).toBeUndefined();
  });
  it('suggests for has:/no:/is: values', () => {
    expect(parse('has:tga').errors[0]).toMatchObject({ code: 'unknown-qualifier', suggestion: 'tag', start: 4, end: 7 });
    expect(parse('is:ovrdue').errors[0]).toMatchObject({ code: 'bad-value', suggestion: 'overdue' });
  });
  it('explains that url-like text needs quotes', () => {
    expect(parse('http://a.com').errors[0].message).toContain('Quote');
  });
  it('reports unterminated quotes over the rest of the input', () => {
    expect(parse('name:"abc').errors).toEqual([expect.objectContaining({ code: 'unterminated-quote', start: 5, end: 9 })]);
    expect(parse('severity:high "abc').errors[0]).toMatchObject({ code: 'unterminated-quote', start: 14, end: 18 });
    expect(parse('name:"a\\"').errors[0]).toMatchObject({ code: 'unterminated-quote' });
  });
  it('reports text after a closing quote', () => {
    expect(parse('name:"a"b').errors[0]).toMatchObject({ code: 'bad-quote' });
    expect(parse('"a"b').errors[0]).toMatchObject({ code: 'bad-quote' });
  });
  it('reports missing values', () => {
    expect(parse('severity:').errors[0]).toMatchObject({ code: 'missing-value', start: 8, end: 9 });
    expect(parse('severity:high,').errors[0]).toMatchObject({ code: 'missing-value', start: 13, end: 14 });
    expect(parse('severity:,high').errors[0]).toMatchObject({ code: 'missing-value' });
    expect(parse('severity:high,,low').errors[0]).toMatchObject({ code: 'missing-value' });
    expect(parse('has:').errors[0]).toMatchObject({ code: 'missing-value' });
    expect(parse('name:""').errors[0]).toMatchObject({ code: 'bad-value' });
  });
  it('reports operators a field cannot use', () => {
    expect(parse('severity:~x').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('url:>x').errors[0]).toMatchObject({ code: 'bad-operator' });
    expect(parse('created:5').errors[0]).toMatchObject({ code: 'invalid-date' });
    expect(parse('is:>new').errors[0]).toMatchObject({ code: 'bad-operator' });
  });
  it('runs field validators', () => {
    expect(parse('port:99999').errors[0]).toMatchObject({ code: 'bad-value' });
    expect(parse('port:80,99999').errors).toHaveLength(1);
  });
  it('is all-or-nothing per term', () => {
    const r = parse('port:80,99999 severity:high');
    expect(r.filter?.items).toEqual([{ field: 'severity', op: 'eq', value: 'high' }]);
  });
  it('strips control characters with an error and never keeps them in values', () => {
    const r = parse('severity:hi\u0000gh name:"a\u0007b" \u202Eport:80');
    expect(r.errors.map((e) => e.code)).toContain('control-char');
    expect(JSON.stringify(r)).not.toContain('\u0000');
    const q = 'name:"a\u0001b"';
    expect(parse(q).errors[0]).toMatchObject({ code: 'control-char', start: 7, end: 8 });
    expect(parse(q).filter?.items[0]).toEqual({ field: 'name', op: 'eq', value: 'ab' });
  });
  describe('text hygiene parity with the server (core-api text-hygiene.ts)', () => {
    // The server rule, verbatim: what it rejects must never leave the client inside a value or the free text.
    const SERVER_UNSAFE = /(?!\t)[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069\p{Cs}]/u;
    // Everything parseQuery would hand to the API: the free text and every condition value, raw (not JSON-escaped).
    const leaks = (q: string): boolean => {
      const r = parse(q);
      const values = (r.filter?.items ?? []).flatMap((i) => ('conditions' in i ? [] : [i.value].flat()));
      return [r.text, ...values].some((v) => SERVER_UNSAFE.test(v));
    };
    // Control characters that are also term separators (\n, \r) are no error outside quotes: they split the term.
    const REJECTED = [
      ...Array.from({ length: 0x20 }, (_, i) => i).filter((c) => c !== 9 && c !== 10 && c !== 13),
      ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
    ];
    const hex = (c: number) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`;

    it.each(REJECTED)('rejects %i (control, bidi) in a value, a quoted value and free text', (c) => {
      const ch = String.fromCharCode(c);
      for (const q of [`severity:hi${ch}gh`, `name:"a${ch}b"`, `hel${ch}lo`, `"two${ch}words"`]) {
        const r = parse(q);
        expect(r.errors.map((e) => e.code), `${hex(c)} in ${q}`).toContain('control-char');
        expect(leaks(q), `${hex(c)} in ${q}`).toBe(false);
      }
    });

    it('rejects U+2028 / U+2029 and line breaks inside quotes, and keeps them out of the value', () => {
      for (const ch of ['\u2028', '\u2029', '\n', '\r', '\r\n']) {
        for (const q of [`name:"a${ch}b"`, `"a${ch}b"`, `name:"a${ch}b",c`]) {
          const label = `${JSON.stringify(ch)} in ${q}`;
          const errors = parse(q).errors.filter((e) => e.code === 'control-char');
          expect(errors, label).toHaveLength(1);
          expect(errors[0], label).toMatchObject({ start: q.indexOf(ch), end: q.indexOf(ch) + ch.length });
          expect(leaks(q), label).toBe(false);
        }
      }
    });

    it('keeps line breaks and U+2028 / U+2029 outside quotes as plain term separators', () => {
      for (const ch of ['\u2028', '\u2029', '\n', '\r', '\r\n']) {
        for (const q of [`name:a${ch}b`, `a${ch}b`, `severity:high${ch}port:80`]) {
          expect(parse(q).errors, `${JSON.stringify(ch)} in ${q}`).toEqual([]);
        }
        expect(parse(`a${ch}b`).text).toBe('a b');
        expect(parse(`name:a${ch}b`).filter?.items[0]).toEqual({ field: 'name', op: 'eq', value: 'a' });
      }
    });

    it.each(['\ud800', '\udbff', '\udc00', '\udfff'])('rejects the lone surrogate %j, in any position', (ch) => {
      for (const q of [`severity:hi${ch}gh`, `name:"a${ch}b"`, `hel${ch}lo`, `"two${ch}words"`, `${ch}`, `a${ch}`, `${ch}a`]) {
        expect(parse(q).errors.map((e) => e.code), q).toContain('control-char');
        expect(leaks(q), q).toBe(false);
      }
    });

    it('keeps a well-formed surrogate pair', () => {
      const r = parse('name:"a😀b" 😀');
      expect(r.errors).toEqual([]);
      expect(r.text).toBe('😀');
      expect(r.filter?.items[0]).toEqual({ field: 'name', op: 'eq', value: 'a😀b' });
    });

    it('never lets any UTF-16 code unit the server rejects through (exhaustive)', () => {
      for (let c = 0; c <= 0xffff; c++) {
        const ch = String.fromCharCode(c);
        if (!SERVER_UNSAFE.test(ch)) continue;
        for (const q of [`name:"a${ch}b"`, `hello${ch}world`, `severity:hi${ch}gh`]) {
          expect(leaks(q), `${hex(c)} in ${q}`).toBe(false);
        }
      }
    });

    it('accepts what the server accepts: ZWJ / ZWNJ, LRM / RLM, emoji sequences, Vietnamese, CJK, Persian', () => {
      const family = '👨\u200d👩\u200d👧';
      const persian = 'می\u200cخواهم';
      const hebrew = 'a\u200fb\u200e';
      const samples = [family, persian, hebrew, 'Tiếng Việt', 'Nguyễn', '日本語', '\u200bzw\u2060j', '👍🏽', '❤\ufe0f'];
      for (const s of samples) {
        for (const q of [`name:"${s}"`, `"${s}"`, ...(s.includes(' ') ? [] : [`name:${s}`, s])]) {
          const r = parse(q);
          expect(r.errors, `${JSON.stringify(s)} in ${q}`).toEqual([]);
        }
        expect(parse(`name:"${s}"`).filter?.items[0], s).toEqual({ field: 'name', op: 'eq', value: s });
        expect(parse(`"${s}"`).text, s).toBe(s);
        if (!s.includes(' ')) {
          expect(parse(`name:${s}`).filter?.items[0], s).toEqual({ field: 'name', op: 'eq', value: s });
          expect(parse(s).text, s).toBe(s);
        }
      }
    });

    it('accepts a TAB as the separator it is', () => {
      expect(parse('severity:high\tport:80').errors).toEqual([]);
    });
  });
  it('does not touch Object.prototype for prototype-like keys', () => {
    for (const q of ['__proto__:x', 'constructor:x', 'toString:x', '-__proto__:x', 'has:__proto__', 'is:constructor', 'no:hasOwnProperty', 'constructor.prototype:x']) {
      const r = parse(q);
      expect(r.errors.length, q).toBeGreaterThan(0);
      expect(r.filter, q).toBeUndefined();
    }
    expect(parse('__proto__:x').errors[0]).toMatchObject({ code: 'unknown-qualifier' });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
  });
});

describe('parseQuery: limits', () => {
  it('rejects input over 2000 characters without throwing and still parses the head', () => {
    const q = `severity:high ${'x'.repeat(QUERY_LIMITS.input)}`;
    const r = parse(q);
    expect(r.errors[0]).toMatchObject({ code: 'input-too-long', start: QUERY_LIMITS.input, end: q.length });
    expect(r.errors.map((e) => e.code)).toEqual(['input-too-long', 'value-too-long']); // the head is 1986 characters of text
    expect(r.filter?.items).toHaveLength(1);
    expect(parse('a'.repeat(QUERY_LIMITS.input)).errors.map((e) => e.code)).toEqual(['value-too-long']);
  });
  it('allows 20 conditions and flags the 21st', () => {
    const ok = Array.from({ length: 20 }, (_, i) => `port:${i + 1}`).join(' ');
    expect(parse(ok)).toMatchObject({ errors: [] });
    const over = parse(`${ok} port:21 port:22`);
    expect(over.filter?.items).toHaveLength(20);
    expect(over.errors).toEqual([expect.objectContaining({ code: 'too-many-conditions', start: ok.length + 1, end: ok.length + 8 }), expect.objectContaining({ code: 'too-many-conditions' })]);
  });
  it('counts both conditions of a range toward the limit', () => {
    const q = `${Array.from({ length: 19 }, (_, i) => `port:${i + 1}`).join(' ')} port:1..2`;
    expect(parse(q).errors[0]).toMatchObject({ code: 'too-many-conditions' });
  });
  it('allows 50 list values and flags the 51st', () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).join(',');
    expect(parse(`port:${list(50)}`).errors).toEqual([]);
    const r = parse(`port:${list(51)}`);
    expect(r.errors).toEqual([expect.objectContaining({ code: 'too-many-values' })]);
    expect(r.filter).toBeUndefined();
  });
  it('allows 255-character values and flags 256', () => {
    expect(parse(`name:${'a'.repeat(255)}`).errors).toEqual([]);
    expect(parse(`name:${'a'.repeat(256)}`).errors[0]).toMatchObject({ code: 'value-too-long' });
    expect(parse(`name:"${'a'.repeat(256)}"`).errors[0]).toMatchObject({ code: 'value-too-long' });
    expect(parse(`created:>${'1'.repeat(256)}`).errors[0]).toMatchObject({ code: 'value-too-long' });
  });
});

describe('serializeQuery / normalizeQuery', () => {
  it('normalises case, spacing, order and merges ranges', () => {
    expect(norm('  SEV:High   login  PORT:80..443 ')).toBe('severity:high port:80..443 login');
    expect(norm('cvss:>=5 cvss:<=8')).toBe('cvss:5..8');
    expect(norm('login severity:high')).toBe('severity:high login');
  });
  it('writes day boundaries back as dates', () => {
    expect(norm('created:2026-01-01')).toBe('created:2026-01-01');
    expect(norm('created:>2026-01-01')).toBe('created:>=2026-01-02');
    expect(norm('created:<=2026-01-01')).toBe('created:<=2026-01-01');
    expect(norm('created:<2026-01-01')).toBe('created:<2026-01-01');
    expect(norm('created:2026-01-01..2026-01-31')).toBe('created:2026-01-01..2026-01-31');
    expect(norm('created:2026-01-01..*')).toBe('created:>=2026-01-01');
    expect(norm('created:>2026-01-01T10:00:00Z')).toBe('created:>2026-01-01T10:00:00.000Z');
    expect(norm('created:>=2026-01-01T10:00:00Z')).toBe('created:>=2026-01-01T10:00:00.000Z');
    expect(norm('created:2026-01-01T10:00:00Z..2026-01-31')).toBe('created:2026-01-01T10:00:00.000Z..2026-01-31');
  });
  it('keeps relative dates in the normalised string', () => {
    expect(norm('created:>@TODAY-30D')).toBe('created:>@today-30d');
    expect(norm('created:@today-7d..@now')).toBe('created:@today-7d..@now');
    expect(norm('created:2026-01-01..@today')).toBe('created:2026-01-01..@today');
    expect(norm('created:@today')).toBe('created:@today');
    expect(norm('created:*..@today-1w severity:high')).toBe('created:*..@today-1w severity:high');
  });
  it('writes flags back as is:', () => {
    expect(norm('new:true')).toBe('is:new');
    expect(norm('overdue:false')).toBe('-is:overdue');
    expect(norm('is:open')).toBe('status:open');
  });
  it('quotes values only when needed and escapes them', () => {
    expect(quoteValue('plain')).toBe('plain');
    expect(quoteValue('two words')).toBe('"two words"');
    expect(quoteValue('a,b')).toBe('"a,b"');
    expect(quoteValue('say "x"')).toBe('"say \\"x\\""');
    expect(quoteValue('back\\slash')).toBe('"back\\\\slash"');
    expect(quoteValue('~tilde')).toBe('"~tilde"');
    expect(quoteValue('>=x')).toBe('">=x"');
    expect(quoteValue('')).toBe('""');
    expect(quoteValue('https://a.com:8443/x')).toBe('https://a.com:8443/x');
    expect(quoteValue('2001:db8::1')).toBe('2001:db8::1');
  });
  it('quotes free text that would be read as a term', () => {
    expect(norm('"a:b" c')).toBe('"a:b" c');
    expect(ser(undefined, 'say "x"')).toBe('say "\\"x\\""');
    expect(parse(ser(undefined, 'a:b c')).text).toBe('a:b c');
    expect(parse(ser(undefined, '-neg:x')).text).toBe('-neg:x');
  });
  it('returns a query with errors unchanged', () => {
    expect(norm('  nope:x   SEV:high ')).toBe('  nope:x   SEV:high ');
  });
  it('serialises a hand-built filter', () => {
    const f: Filter = {
      logic: 'and',
      items: [
        { field: 'severity', op: 'in', value: ['critical', 'high'] },
        { field: 'tag', op: 'notContains', value: 'false positive' },
        { field: 'cve', op: 'exists', value: '' },
        { field: 'created', op: 'gte', value: '2026-01-01T00:00:00.000Z' },
      ],
    };
    expect(ser(f, 'login')).toBe('severity:critical,high -tag:~"false positive" has:cve created:>=2026-01-01 login');
  });
  it('flattens AND groups and single-condition groups', () => {
    const f: Filter = {
      logic: 'and',
      items: [
        { logic: 'and', conditions: [{ field: 'port', op: 'eq', value: '80' }, { field: 'port', op: 'eq', value: '81' }] },
        { logic: 'or', conditions: [{ field: 'host', op: 'eq', value: 'a' }] },
      ],
    };
    expect(ser(f)).toBe('port:80 port:81 host:a');
  });
  it('reports filters it cannot express instead of rewriting them', () => {
    const orRoot: Filter = { logic: 'or', items: [{ field: 'port', op: 'eq', value: '80' }, { field: 'port', op: 'eq', value: '81' }] };
    const orGroup: Filter = { logic: 'and', items: [{ logic: 'or', conditions: [{ field: 'port', op: 'eq', value: '80' }, { field: 'host', op: 'eq', value: 'a' }] }] };
    expect(serializeQuery(orRoot, '', F)).toMatchObject({ ok: false, reason: 'or-logic' });
    expect(serializeQuery(orGroup, '', F)).toMatchObject({ ok: false, reason: 'group' });
    expect(serializeQuery({ logic: 'and', items: [{ field: 'nope', op: 'eq', value: 'x' }] }, '', F)).toMatchObject({ ok: false, reason: 'unknown-field' });
    expect(serializeQuery({ logic: 'and', items: Array(21).fill({ field: 'port', op: 'eq', value: '1' }) }, '', F)).toMatchObject({ ok: false, reason: 'too-many-conditions' });
    for (const bad of [
      { field: 'severity', op: 'eq', value: 'HIGH' },
      { field: 'severity', op: 'gt', value: '1' },
      { field: 'created', op: 'eq', value: '2026-01-01T00:00:00.000Z' },
      { field: 'created', op: 'gte', value: 'yesterday' },
      { field: 'port', op: 'gte', value: 'x' },
      { field: 'port', op: 'in', value: [] },
      { field: 'name', op: 'eq', value: ['a'] },
      { field: 'name', op: 'exists', value: '' },
      { field: 'ip', op: 'inSubnet', value: ['1.2.3.4'] },
      { field: 'port', op: 'eq', value: '99999' },
    ] as FilterCondition[]) {
      expect(serializeQuery({ logic: 'and', items: [bad] }, '', F), JSON.stringify(bad)).toMatchObject({ ok: false, reason: 'not-expressible' });
    }
  });
  it('canSerialize mirrors serializeQuery and accepts an OR root with one item', () => {
    expect(canSerialize(undefined, F)).toBe(true);
    expect(canSerialize({ logic: 'or', items: [{ field: 'port', op: 'eq', value: '80' }] }, F)).toBe(true);
    expect(canSerialize({ logic: 'or', items: [{ field: 'port', op: 'eq', value: '80' }, { field: 'port', op: 'eq', value: '81' }] }, F)).toBe(false);
  });
  it('round-trips a filter that came from the old JSON URL format', () => {
    const f = decodeFilter(encodeFilter({ logic: 'and', items: [{ field: 'host', op: 'contains', value: 'api' }, { field: 'port', op: 'in', value: ['80', '443'] }] }))!;
    expect(ser(f)).toBe('host:~api port:80,443');
  });
});

// Deterministic generator (mulberry32) so failures reproduce.
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['alpha', 'Beta', 'x y', 'a,b', 'say "hi"', 'back\\slash', 'a:b', 'https://a.com:8443/p', '~tilde', '>gt', 'Lỗ hổng', '日本語', '..', '*', '-dash', 'a=b', 'two  spaces'];
const DAYS = ['2026-01-01', '2026-02-28', '2028-02-29', '2026-12-31', '2025-06-15'];
const DATETIMES = ['2026-01-01T10:00:00Z', '2026-05-05T23:59:59.999Z', '2026-05-05T00:00:00+07:00'];
const RELATIVE = ['@today', '@today-7d', '@today+1w', '@now', '@now-12h', '@today-1m', '@today-1y'];

function genTerm(r: () => number, withRelative: boolean): string {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const neg = () => (r() < 0.3 ? '-' : '');
  const list = (xs: readonly string[]) => {
    const n = 1 + Math.floor(r() * 3);
    return Array.from({ length: n }, () => pick(xs)).join(',');
  };
  const dateTok = () => pick([...DAYS, ...DATETIMES, ...(withRelative ? RELATIVE : [])]);
  switch (Math.floor(r() * 16)) {
    case 0: return `${neg()}severity:${list(['CRITICAL', 'high', 'Medium', 'low', 'INFO'])}`;
    case 1: return `${neg()}status:${list(['open', 'Closed', 'fixed'])}`;
    case 2: return `${neg()}name:${list(WORDS.map(quoteValue))}`;
    case 3: return `${neg()}tag:~${quoteValue(pick(WORDS))}`;
    case 4: return `${neg()}host:${list(['A.example.com', 'b.example.com'])}`;
    case 5: return `${r() < 0.5 ? 'has' : 'no'}:${pick(['cve', 'tag', 'port', 'cvss', 'ip'])}`;
    case 6: return `${neg()}is:${pick(['new', 'overdue', 'open'])}`.replace('-is:open', 'is:open');
    case 7: return `port:${pick(['>', '>=', '<', '<=', ''])}${pick(['1', '80', '443', '65535'])}`;
    case 8: return `port:${pick(['1', '80'])}..${pick(['443', '8080', '65535'])}`;
    case 9: return `cvss:${pick(['0.5..*', '*..9', '3..7.5', '>=7', '<4'])}`;
    case 10: return `${neg()}port:${list(['22', '80', '443', '8080'])}`;
    case 11: return `created:${pick(['>', '>=', '<', '<=', ''])}${dateTok()}`.replace(/^created:(?=\d{4}-\d{2}-\d{2}T|@now)/, 'created:>=');
    case 12: return `created:${pick([...DAYS, ...(withRelative ? ['@today-30d', '@today'] : [])])}..${pick(['2027-01-01', '2026-12-31', ...(withRelative ? ['@today+1y'] : [])])}`;
    case 13: return `ip:${pick(['10.0.0.0/8,192.168.0.0/16', '2001:db8::/32', '10.0.0.0/8'])}`;
    case 14: return `${neg()}ip:${list(['10.0.0.1', 'FE80::1', '::1', '2001:DB8::2'])}`.replace(/^-?ip:/, (m) => m);
    default: return pick(['login', '"two words"', 'a/b:c', '-foo', '"a:b"', 'say']);
  }
}

describe('round-trip invariants (seeded generator)', () => {
  const run = (seed: number, withRelative: boolean) => {
    const r = rng(seed);
    const count = 1 + Math.floor(r() * 5);
    return Array.from({ length: count }, () => genTerm(r, withRelative)).join(r() < 0.2 ? '   ' : ' ');
  };

  it('serialize(parse(s)) == normalize(s) and parse(serialize(f)) == f for absolute queries', () => {
    let checked = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const s = run(seed, false);
      const parsed = parse(s);
      if (parsed.errors.length > 0) continue; // generator may build a deliberately invalid combo
      checked++;
      const out = serializeQuery(parsed.filter, parsed.text, F);
      expect(out.ok, `${s} -> ${JSON.stringify(out)}`).toBe(true);
      if (!out.ok) continue;
      expect(out.q, s).toBe(norm(s));
      expect(norm(out.q), `idempotent: ${s}`).toBe(out.q);
      const back = parse(out.q);
      expect(back.errors, out.q).toEqual([]);
      expect(back.filter, out.q).toEqual(parsed.filter);
      expect(back.text, out.q).toBe(parsed.text);
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('keeps relative dates through normalize and stays idempotent', () => {
    let relative = 0;
    for (let seed = 5000; seed < 6500; seed++) {
      const s = run(seed, true);
      const parsed = parse(s);
      if (parsed.errors.length > 0) continue;
      const n = norm(s);
      expect(norm(n), s).toBe(n);
      const again = parse(n);
      expect(again.errors, n).toEqual([]);
      expect(again.filter, `${s} => ${n}`).toEqual(parsed.filter);
      expect(again.text).toBe(parsed.text);
      expect(again.hasRelative).toBe(parsed.hasRelative);
      if (parsed.hasRelative) {
        relative++;
        expect(n).toMatch(/@(today|now)/);
      }
    }
    expect(relative).toBeGreaterThan(100);
  });

  it('round-trips every operator and type explicitly', () => {
    const cases: FilterCondition[] = [
      { field: 'severity', op: 'eq', value: 'high' }, { field: 'severity', op: 'neq', value: 'info' },
      { field: 'severity', op: 'in', value: ['high', 'low'] }, { field: 'severity', op: 'notIn', value: ['high', 'low'] },
      { field: 'name', op: 'contains', value: 'a b' }, { field: 'name', op: 'notContains', value: 'a"b' },
      { field: 'name', op: 'eq', value: 'x:y,z' }, { field: 'port', op: 'eq', value: '80' }, { field: 'port', op: 'neq', value: '80' },
      { field: 'port', op: 'in', value: ['80', '81'] }, { field: 'port', op: 'notIn', value: ['80', '81'] },
      { field: 'port', op: 'gt', value: '80' }, { field: 'port', op: 'gte', value: '80' }, { field: 'port', op: 'lt', value: '80' }, { field: 'port', op: 'lte', value: '80' },
      { field: 'ip', op: 'inSubnet', value: ['10.0.0.0/8'] }, { field: 'ip', op: 'eq', value: '::1' }, { field: 'ip', op: 'contains', value: '10.' },
      { field: 'cve', op: 'exists', value: '' }, { field: 'cve', op: 'missing', value: '' },
      { field: 'isNew', op: 'eq', value: 'true' }, { field: 'isNew', op: 'eq', value: 'false' },
      { field: 'target', op: 'eq', value: '6f9619ff-8b86-d011-b42d-00c04fc964ff' },
      { field: 'created', op: 'gt', value: '2026-01-01T10:00:00.000Z' }, { field: 'created', op: 'gte', value: '2026-01-01T00:00:00.000Z' },
      { field: 'created', op: 'gte', value: '2026-01-01T10:00:00.000Z' }, { field: 'created', op: 'lt', value: '2026-01-01T00:00:00.000Z' },
      { field: 'created', op: 'lt', value: '2026-01-01T10:00:00.000Z' }, { field: 'created', op: 'lte', value: '2026-01-01T23:59:59.999Z' },
      { field: 'created', op: 'lte', value: '2026-01-01T10:00:00.000Z' },
    ];
    for (const c of cases) {
      const f: Filter = { logic: 'and', items: [c] };
      const q = ser(f);
      const back = parse(q);
      expect(back.errors, q).toEqual([]);
      expect(back.filter, q).toEqual(f);
    }
  });

  it('round-trips date ranges and pairs', () => {
    const range = (a: string, b: string): Filter => ({ logic: 'and', items: [{ field: 'created', op: 'gte', value: a }, { field: 'created', op: 'lte', value: b }] });
    for (const f of [
      range('2026-01-01T00:00:00.000Z', '2026-01-01T23:59:59.999Z'),
      range('2026-01-01T00:00:00.000Z', '2026-01-31T23:59:59.999Z'),
      range('2026-01-01T10:00:00.000Z', '2026-01-31T23:59:59.999Z'),
      range('2026-01-01T00:00:00.000Z', '2026-01-31T10:00:00.000Z'),
    ]) {
      const q = ser(f);
      expect(parse(q).filter, q).toEqual(f);
    }
  });
});

describe('robustness', () => {
  it('never throws and always returns well-formed offsets (random strings)', () => {
    const r = rng(42);
    const alphabet = ['a', 'b', 'x', 'severity', 'port', 'created', ':', ':', ',', '-', '"', '\\', ' ', ' ', '~', '>', '<', '=', '.', '..', '*', '@', 'today', '1', '9', '\u0000', '\u202e', '\n', 'é', '日', '😀', 'has:', 'no:', 'is:', '2026-01-01', '/', '8'];
    const started = Date.now();
    for (let i = 0; i < 4000; i++) {
      const len = Math.floor(r() * 60);
      let q = '';
      for (let j = 0; j < len; j++) q += alphabet[Math.floor(r() * alphabet.length)];
      const result = parse(q);
      for (const e of result.errors) {
        expect(e.start, q).toBeGreaterThanOrEqual(0);
        expect(e.end, q).toBeGreaterThanOrEqual(e.start);
        expect(e.end, q).toBeLessThanOrEqual(q.length);
      }
      expect(tokenize(q).map((t) => t.raw).join('')).toBe(q);
      const n = norm(q);
      if (result.errors.length === 0) expect(norm(n)).toBe(n);
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('survives arbitrary UTF-16 including lone surrogates', () => {
    const r = rng(7);
    for (let i = 0; i < 500; i++) {
      let q = '';
      for (let j = 0; j < 40; j++) q += String.fromCharCode(Math.floor(r() * 0x10000));
      expect(() => parse(q)).not.toThrow();
      expect(() => tokenize(q)).not.toThrow();
    }
  });

  it('handles non-string input defensively', () => {
    expect(parseQuery(undefined as unknown as string, F, NOW)).toMatchObject({ filter: undefined, text: '', errors: [] });
    expect(tokenize(null as unknown as string)).toEqual([]);
    expect(normalizeQuery(undefined as unknown as string, F)).toBe('');
  });

  it('turns a throwing validator into an error instead of throwing', () => {
    const boom = [{ ...F[8], validate: () => { throw new Error('boom'); } }];
    const r = parseQuery('port:1', boom, NOW);
    expect(r.errors[0]).toMatchObject({ code: 'internal' });
    expect(r.filter).toBeUndefined();
  });

  it('stays linear on pathological inputs', () => {
    const inputs = [
      '"'.repeat(2000), ',' .repeat(2000), 'a:'.repeat(1000), '-a:'.repeat(660), 'port:' + '1..'.repeat(600), 'port:' + '1,'.repeat(990),
      'name:"' + '\\"'.repeat(990), '\\'.repeat(2000), '-'.repeat(2000), 'created:' + '@'.repeat(1900), 'x'.repeat(5000), ('severity:' + 'h'.repeat(20) + ' ').repeat(95),
      'ip:' + ':'.repeat(1900), 'ip:' + '1.'.repeat(900), '~'.repeat(2000), '>='.repeat(1000), ('sevrity:x ').repeat(190),
    ];
    for (const q of inputs) {
      const t0 = performance.now();
      const r = parse(q);
      tokenize(q);
      norm(q);
      expect(performance.now() - t0, q.slice(0, 30)).toBeLessThan(500);
      expect(r.errors.length).toBeLessThanOrEqual(50);
    }
  });

  it('scales roughly linearly with input length', () => {
    const time = (n: number) => {
      const q = 'severity:high '.repeat(Math.floor(n / 14));
      const t0 = performance.now();
      for (let i = 0; i < 20; i++) parseQuery(q, F, NOW);
      return performance.now() - t0;
    };
    time(1000); // warm up
    const small = Math.max(time(1000), 0.5);
    const big = time(2000);
    expect(big / small).toBeLessThan(10);
  });
});

describe('filter-model: exists / missing', () => {
  const fields = [{ key: 'cve', label: 'CVE', operators: ['eq', 'exists', 'missing'] as const, useSuggestions: () => ({ options: [], isFetching: false }) }];
  const f = (fs = fields) => fs.map((x) => ({ ...x, operators: [...x.operators] }));
  it('accepts only the empty value for nullary ops and rejects it for the rest', () => {
    const wire = (op: string, value: unknown) => decodeFilter(JSON.stringify({ logic: 'and', items: [{ field: 'cve', op, value }] }));
    expect(wire('exists', '')).toBeDefined();
    expect(wire('missing', '')).toBeDefined();
    expect(wire('exists', 'x')).toBeUndefined();
    expect(wire('missing', ['x'])).toBeUndefined();
    expect(wire('eq', '')).toBeUndefined();
    expect(wire('eq', 'x')).toBeDefined();
    expect(wire('in', [])).toBeDefined();
    expect(wire('bogus', '')).toBeUndefined();
  });
  it('encodes and decodes them losslessly', () => {
    const filter: Filter = { logic: 'and', items: [{ field: 'cve', op: 'exists', value: '' }] };
    expect(decodeFilter(encodeFilter(filter))).toEqual(filter);
  });
  it('does not require a value and renders without one', () => {
    const c: FilterCondition = { field: 'cve', op: 'missing', value: '' };
    expect(conditionError(c, f())).toBeNull();
    expect(filterError({ logic: 'and', items: [c] }, f())).toBeNull();
    const text = filterToText({ logic: 'and', items: [c] }, f());
    expect(text.startsWith('CVE ')).toBe(true);
    expect(text).not.toContain('""');
    expect(filterToText({ logic: 'and', items: [c, { field: 'cve', op: 'eq', value: 'CVE-1' }] }, f())).toMatch(/ AND CVE = "CVE-1"$/);
  });
  it('clears the value when switching a condition to a nullary op', () => {
    const filter: Filter = { logic: 'and', items: [{ field: 'cve', op: 'eq', value: 'CVE-1' }] };
    expect(updateCondition(filter, [0], { op: 'exists' }, f()).items[0]).toEqual({ field: 'cve', op: 'exists', value: '' });
  });
});

describe('parseQuery: expensive conditions', () => {
  // tag / cve / url / overdue are expensive for every op, host only for contains / notContains.
  const HEAVY_KEYS = new Set(['tag', 'cve', 'url', 'overdue']);
  const HF: FieldConfig[] = F.map((f) => (HEAVY_KEYS.has(f.key) ? { ...f, heavy: true } : f.key === 'host' ? { ...f, heavy: ['contains', 'notContains'] as const } : f));
  const hparse = (q: string) => parseQuery(q, HF, NOW);
  const terms = (n: number, start = 0) => Array.from({ length: n }, (_, i) => `tag:t${start + i}`);

  it('mirrors the server cap', () => {
    expect(QUERY_LIMITS.heavy).toBe(6);
  });
  it('allows 6 expensive conditions', () => {
    const r = hparse(terms(6).join(' '));
    expect(r.errors).toEqual([]);
    expect(r.filter?.items).toHaveLength(6);
  });
  it('flags the 7th at its term and drops it', () => {
    const six = terms(6).join(' ');
    const q = `${six} tag:t6`;
    const r = hparse(q);
    expect(r.errors).toEqual([
      expect.objectContaining({ code: 'too-many-heavy', start: six.length + 1, end: q.length, message: 'Too many expensive conditions (max 6): narrow the query' }),
    ]);
    expect(r.filter?.items).toHaveLength(6);
  });
  it('flags every expensive term past the cap but still takes the cheap ones', () => {
    const r = hparse(`${terms(6).join(' ')} tag:a severity:high cve:x url:y`);
    expect(r.errors.map((e) => e.code)).toEqual(['too-many-heavy', 'too-many-heavy', 'too-many-heavy']);
    expect(r.filter?.items).toHaveLength(7);
  });
  it('counts across fields and counts only the heavy ops of a per-op field', () => {
    expect(hparse('tag:a cve:b url:c is:overdue host:~d -host:~e').errors).toEqual([]);
    expect(hparse('tag:a cve:b url:c is:overdue host:~d -host:~e host:~f').errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
    // host:x is an equality: cheap, any number of them.
    expect(hparse(`${terms(6).join(' ')} host:a host:b host:c`).errors).toEqual([]);
  });
  it('treats has: / no: on a field flagged heavy: true as expensive, and on a per-op field as cheap', () => {
    const q = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? 'no:tag' : 'has:tag')).join(' ');
    expect(hparse(q(6)).errors).toEqual([]);
    expect(hparse(q(7)).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy', start: q(6).length + 1 })]);
    const perOp = F.map((f) => (f.key === 'tag' ? { ...f, heavy: ['contains'] as const } : f));
    expect(parseQuery(Array.from({ length: 9 }, (_, i) => (i % 2 ? 'no:tag' : 'has:tag')).join(' '), perOp, NOW).errors).toEqual([]);
  });
  it('counts both sides of a range term and every condition of a comma list as one each', () => {
    const rangeF: FieldConfig[] = F.map((f) => (f.key === 'port' ? { ...f, heavy: true } : f));
    expect(parseQuery('port:1..2 port:3..4 port:5..6', rangeF, NOW).errors).toEqual([]); // 6 conditions
    expect(parseQuery('port:1..2 port:3..4 port:5..6 port:7', rangeF, NOW).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
    expect(parseQuery(`port:${Array.from({ length: 23 }, (_, i) => i + 1).join(',')}`, rangeF, NOW).errors).toEqual([]); // one 'in', weight 6
  });
  it('is not applied to fields without a heavy flag', () => {
    expect(parse(Array.from({ length: 12 }, (_, i) => `tag:t${i}`).join(' ')).errors).toEqual([]);
  });

  describe('weights of list conditions', () => {
    const list = (field: string, n: number, start = 0) => `${field}:${Array.from({ length: n }, (_, i) => `v${start + i}`).join(',')}`;

    it('weighs a heavy list 1 + floor(distinct values / 4): 3 values weigh 1, 4 weigh 2', () => {
      // cve:<3> = 1, tag:<4> = 2, url:x = 1 -> 4; two more singles reach 6.
      expect(hparse(`${list('cve', 3)} ${list('tag', 4)} url:x tag:a tag:b`).errors).toEqual([]);
      expect(hparse(`${list('cve', 3)} ${list('tag', 4)} url:x tag:a tag:b tag:c`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
    });
    it('accepts a list of 23 distinct values and rejects one of 24 at its term', () => {
      expect(hparse(list('cve', 23)).errors).toEqual([]);
      expect(hparse(list('cve', 23)).filter?.items).toHaveLength(1);
      const q = list('cve', 24);
      const r = hparse(q);
      expect(r.errors).toEqual([expect.objectContaining({ code: 'too-many-heavy', start: 0, end: q.length })]);
      expect(r.filter).toBeUndefined();
    });
    it('weighs a negated list the same, and a list on a per-op field only for the heavy ops', () => {
      expect(hparse(`-${list('cve', 23)}`).errors).toEqual([]);
      expect(hparse(`-${list('cve', 24)}`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
      // host is heavy for contains only: an 'in' list is cheap, however long.
      expect(hparse(list('host', 40)).errors).toEqual([]);
    });
    it('adds the weight of a list to the conditions already counted', () => {
      expect(hparse(list('cve', 20)).errors).toEqual([]); // 1 + 5 = 6
      expect(hparse(`${list('cve', 20)} tag:a`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
      expect(hparse(`${list('cve', 8)} ${list('tag', 8)}`).errors).toEqual([]); // 3 + 3 = 6
      expect(hparse(`${list('cve', 8)} ${list('tag', 8)} url:x`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]); // 7
    });
    it('does not weigh a has: / no: term by values, and a single value is one unit', () => {
      expect(hparse(`${list('cve', 3)} ${list('tag', 3)} ${list('url', 1)} has:tag has:cve no:tag`).errors).toEqual([]);
    });
  });

  describe('free text', () => {
    const text = { textHeavy: 1, textConditions: 1 };
    const long = (n: number) => 'a'.repeat(n);
    const tags = (n: number) => terms(n).join(' ');
    const tparse = (q: string, options: ParseOptions = text) => parseQuery(q, HF, NOW, options);

    it('counts as one expensive condition when the page says the server counts it', () => {
      expect(tparse(`${tags(5)} hello`).errors).toEqual([]);
      const q = `${tags(6)} hello`;
      expect(tparse(q).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy', start: terms(5).join(' ').length + 1, end: tags(6).length })]);
    });
    it('counts whatever its position in the query', () => {
      const q = `hello ${tags(6)}`;
      expect(tparse(q).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy', start: 'hello '.length + terms(5).join(' ').length + 1 })]);
      expect(tparse(`${tags(3)} hello ${terms(3, 3).join(' ')}`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
    });
    it('counts a quoted phrase, once however many words', () => {
      expect(tparse(`${tags(5)} "two words"`).errors).toEqual([]);
      expect(tparse(`${tags(6)} "two words"`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
    });
    it('caps the whole free text at the server length, not each word', () => {
      expect(tparse(long(255), {}).errors).toEqual([]);
      expect(tparse(long(256), {}).errors).toEqual([expect.objectContaining({ code: 'value-too-long', start: 0, end: 256 })]);
      // Two words of 128 join into 257 characters with the space.
      expect(tparse(`${long(128)} ${long(128)}`, {}).errors).toEqual([expect.objectContaining({ code: 'value-too-long', start: 0, end: 257 })]);
      expect(tparse(`${long(127)} ${long(127)}`, {}).errors).toEqual([]);
      expect(tparse(`"${long(100)} ${long(100)}" ${long(100)}`, {}).errors).toEqual([expect.objectContaining({ code: 'value-too-long' })]);
      expect(tparse(`${long(100)} severity:high ${long(100)} ${long(60)}`, {}).errors).toEqual([expect.objectContaining({ code: 'value-too-long', start: 0 })]);
      expect(tparse(`${long(256)} `, {}).filter).toBeUndefined();
    });
    it('counts an empty quoted phrase as no text at all: nothing is sent as q', () => {
      for (const empty of ['""', '" "', '"\t"', '"\u00a0"']) {
        expect(tparse(`${tags(6)} ${empty}`).errors, empty).toEqual([]);
        expect(tparse(`${empty} ${tags(6)}`).errors, empty).toEqual([]);
        expect(tparse(empty).text, empty).toBe('');
      }
      expect(tparse(`${tags(6)} foo`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
      expect(tparse(`${tags(6)} "a b"`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
      expect(tparse(`${tags(6)} "" "a b"`).errors).toEqual([expect.objectContaining({ code: 'too-many-heavy' })]);
    });
    it('counts context conditions whatever the query holds, and only as conditions', () => {
      const conditions = (n: number) => Array.from({ length: n }, (_, i) => `host:h${i}`).join(' ');
      const ctxOpts = { contextConditions: 1 };
      expect(tparse(conditions(20), ctxOpts).errors).toEqual([expect.objectContaining({ code: 'too-many-conditions' })]);
      expect(tparse(conditions(19), ctxOpts).errors).toEqual([]);
      expect(tparse(conditions(20), {}).errors).toEqual([]);
      expect(tparse(conditions(20), { contextConditions: 0 }).errors).toEqual([]);
      // Nothing expensive: six heavy terms still fit.
      expect(tparse(tags(6), ctxOpts).errors).toEqual([]);
      // Next to the free text: 18 + text 1 + context 1 = 20.
      const both = { textHeavy: 1, textConditions: 1, contextConditions: 1 };
      expect(tparse(`${conditions(18)} hello`, both).errors).toEqual([]);
      expect(tparse(`${conditions(19)} hello`, both).errors).toEqual([expect.objectContaining({ code: 'too-many-conditions' })]);
      expect(tparse(conditions(19), both).errors).toEqual([]);
    });
    it('makes serializeQuery and canSerialize count the context conditions', () => {
      const filter = (n: number): Filter => ({ logic: 'and', items: Array.from({ length: n }, (_, i): FilterCondition => ({ field: 'host', op: 'eq', value: `h${i}` })) });
      expect(serializeQuery(filter(20), '', HF, {})).toMatchObject({ ok: true });
      expect(serializeQuery(filter(20), '', HF, { contextConditions: 1 })).toMatchObject({ ok: false });
      expect(serializeQuery(filter(19), '', HF, { contextConditions: 1 })).toMatchObject({ ok: true });
      expect(canSerialize(filter(20), HF, { contextConditions: 1 })).toBe(false);
      expect(canSerialize(filter(19), HF, { contextConditions: 1 })).toBe(true);
    });
    it('counts nothing without free text', () => {
      expect(tparse(tags(6)).errors).toEqual([]);
      expect(tparse(`${tags(6)} `).errors).toEqual([]);
    });
    it('counts nothing when the page adds nothing (the assets list)', () => {
      expect(tparse(`${tags(6)} hello`, {}).errors).toEqual([]);
      expect(parseQuery(`${tags(6)} hello`, HF, NOW).errors).toEqual([]);
    });
    it('counts as one condition against the condition cap', () => {
      const conditions = (n: number) => Array.from({ length: n }, (_, i) => `host:h${i}`).join(' ');
      expect(tparse(`${conditions(19)} hello`).errors).toEqual([]);
      expect(tparse(`${conditions(20)} hello`).errors).toEqual([expect.objectContaining({ code: 'too-many-conditions' })]);
      expect(tparse(conditions(20)).errors).toEqual([]);
    });
    it('makes serializeQuery refuse a text + filter the server would reject, and accept the one it takes', () => {
      const filter = (n: number): Filter => ({ logic: 'and', items: Array.from({ length: n }, (_, i): FilterCondition => ({ field: 'tag', op: 'eq', value: `t${i}` })) });
      expect(serializeQuery(filter(5), 'hello', HF, text)).toMatchObject({ ok: true });
      expect(serializeQuery(filter(6), 'hello', HF, text)).toMatchObject({ ok: false, reason: 'not-expressible', message: 'Too many expensive conditions (max 6): narrow the query' });
      expect(serializeQuery(filter(6), 'hello', HF)).toMatchObject({ ok: true });
    });
  });
  it('makes serializeQuery refuse a filter the server would reject', () => {
    const filter: Filter = { logic: 'and', items: Array.from({ length: 7 }, (_, i): FilterCondition => ({ field: 'tag', op: 'eq', value: `t${i}` })) };
    expect(serializeQuery(filter, '', HF)).toMatchObject({ ok: false, reason: 'not-expressible', message: 'Too many expensive conditions (max 6): narrow the query' });
  });
});
