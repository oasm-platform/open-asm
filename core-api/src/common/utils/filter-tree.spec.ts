import {
  checkFilterSchema,
  compileFilter,
  dateField,
  FILTER_LIMITS,
  heavyWeight,
  isIsoDateTime,
  parseFilterParam,
  utcDateField,
  validateFilter,
  type FilterSchema,
} from './filter-tree';

const cond = (field: string, op: string, value?: unknown) =>
  value === undefined ? { field, op } : { field, op, value };
const root = (...items: unknown[]) => ({ logic: 'and', items });

// Nullable column on purpose: "x" can be NULL, "tags" can be empty.
const SCHEMA: FilterSchema<'x' | 'tags' | 'created' | 'utcCreated' | 'plain'> = {
  x: {
    ops: ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn', 'exists', 'missing'],
    any: (p) => `t.x = ANY(${p})`,
    like: (p) => `t.x ILIKE ${p}`,
    present: () => "COALESCE(t.x <> '', false)",
  },
  tags: {
    ops: ['exists', 'missing'],
    any: (p) => `t.tags && ${p}`,
    present: () => 'COALESCE(cardinality(t.tags) > 0, false)',
  },
  created: { ops: ['gt', 'gte', 'lt', 'lte'], ...dateField('t."createdAt"') },
  utcCreated: { ops: ['gt', 'gte', 'lt', 'lte'], ...utcDateField('t."createdAt"') },
  plain: { ops: ['eq'], any: (p) => `t.plain = ANY(${p})` },
};

const validate = (input: unknown) => validateFilter(SCHEMA, input);
const compile = (...items: unknown[]) => compileFilter(SCHEMA, { logic: 'and', items } as never, 'f');

describe('exists / missing (nullary ops)', () => {
  it.each([
    ['value omitted', root(cond('x', 'exists'))],
    ['empty string value', root(cond('x', 'missing', ''))],
    ['missing, value omitted', root(cond('tags', 'missing'))],
    ['inside a group', root({ logic: 'or', conditions: [cond('x', 'exists'), cond('plain', 'eq', 'a')] })],
  ])('accepts %s', (_, input) => {
    expect(validate(input)).toBeNull();
  });

  it.each([
    ['a non-empty string', root(cond('x', 'exists', 'yes'))],
    ['an array', root(cond('x', 'missing', ['a']))],
    ['an empty array', root(cond('x', 'missing', []))],
    ['null', root(cond('x', 'exists', null))],
    ['a number', root(cond('x', 'exists', 0))],
    ['an object', root(cond('x', 'exists', {}))],
    ['whitespace', root(cond('x', 'exists', ' '))],
    ['a field that does not allow the op', root(cond('plain', 'exists'))],
    ['a field that does not allow missing', root(cond('created', 'missing'))],
  ])('rejects %s', (_, input) => {
    expect(validate(input)).toEqual(expect.any(String));
  });

  it('keeps the value rules of the other ops', () => {
    expect(validate(root(cond('x', 'eq')))).toEqual(expect.any(String));
    expect(validate(root(cond('x', 'eq', '')))).toEqual(expect.any(String));
    expect(validate(root(cond('x', 'in', [])))).toEqual(expect.any(String));
  });

  it('compiles exists to the presence fragment, without params', () => {
    expect(compile(cond('x', 'exists'))).toEqual({
      sql: "((COALESCE(t.x <> '', false)))",
      params: {},
    });
  });

  it('compiles missing NULL-safely so rows with a NULL value are kept', () => {
    expect(compile(cond('x', 'missing', ''))).toEqual({
      sql: "(NOT COALESCE((COALESCE(t.x <> '', false)), false))",
      params: {},
    });
  });

  it('ignores any value sent with a nullary op when compiling', () => {
    const r = compile(cond('tags', 'exists', ''));
    expect(r?.params).toEqual({});
    expect(r?.sql).toContain('cardinality(t.tags)');
  });

  it('keeps param names unique when nullary and valued conditions are mixed', () => {
    const r = compile(cond('x', 'exists'), cond('x', 'eq', 'a'), cond('x', 'missing'), cond('plain', 'eq', 'b'));
    expect(Object.keys(r!.params)).toHaveLength(2);
    expect(new Set(Object.keys(r!.params)).size).toBe(2);
  });

  it('counts nullary conditions towards the condition limit', () => {
    const items = Array.from({ length: FILTER_LIMITS.conditions + 1 }, () => cond('x', 'exists'));
    expect(validate(root(...items))).toContain('more than');
    expect(validate(root(...items.slice(1)))).toBeNull();
  });

  it('refuses to compile exists/missing for a schema without a present fragment', () => {
    const broken = { x: { ops: ['exists'], any: (p: string) => p } } as unknown as FilterSchema<'x'>;
    expect(() => compileFilter(broken, { logic: 'and', items: [cond('x', 'exists')] } as never, 'f')).toThrow(/present/);
  });
});

describe('NULL-safe negation', () => {
  it('neq / notIn keep rows where the column is NULL', () => {
    expect(compile(cond('x', 'neq', 'a'))?.sql).toBe('(NOT COALESCE((t.x = ANY(:f0)), false))');
    expect(compile(cond('x', 'notIn', ['a', 'b']))?.sql).toBe('(NOT COALESCE((t.x = ANY(:f0)), false))');
  });

  it('notContains keeps rows where the column is NULL', () => {
    expect(compile(cond('x', 'notContains', 'a'))?.sql).toBe('(NOT COALESCE((t.x ILIKE :f0), false))');
  });

  it('positive ops are not negated', () => {
    expect(compile(cond('x', 'eq', 'a'))?.sql).toBe('((t.x = ANY(:f0)))');
    expect(compile(cond('x', 'contains', 'a'))?.sql).toBe('((t.x ILIKE :f0))');
  });
});

describe('isIsoDateTime', () => {
  it.each([
    '2026-01-01',
    '2026-01-01T00:00',
    '2026-01-01T10:20:30',
    '2026-01-01T10:20:30Z',
    '2026-01-01T10:20:30.123Z',
    '2026-01-01T10:20:30.123456+07:00',
    '2026-01-01T10:20:30-05:30',
    '2024-02-29',
    '2026-12-31T23:59:59.999Z',
  ])('accepts %s', (v) => {
    expect(isIsoDateTime(v)).toBe(true);
  });

  it.each([
    '',
    'today',
    '2026-1-1',
    '26-01-01',
    '2026-01-01 10:20:30',
    '2026-01-01T10',
    '2026-02-30',
    '2025-02-29',
    '2026-13-01',
    '2026-00-10',
    '2026-01-00',
    '2026-01-01T24:00:00Z',
    '2026-01-01T10:60:00Z',
    '2026-01-01T10:20:60Z',
    '2026-01-01T10:20:30+25:00',
    '2026-01-01T10:20:30+07',
    '2026-01-01T10:20:30+0700',
    '0000-01-01',
    '2026-01-01; DROP TABLE x',
    "2026-01-01'",
    '2026-01-01T10:20:30Z\n',
    '+012026-01-01',
    ' 2026-01-01',
    '2026-01-01T10:20:30.Z',
  ])('rejects %j', (v) => {
    expect(isIsoDateTime(v)).toBe(false);
  });
});

describe('date fields', () => {
  it('accepts ISO values with gt/gte/lt/lte', () => {
    for (const op of ['gt', 'gte', 'lt', 'lte']) {
      expect(validate(root(cond('created', op, '2026-01-01T00:00:00Z')))).toBeNull();
    }
  });

  it.each([
    ['a free-text value', root(cond('created', 'gt', 'yesterday'))],
    ['an impossible date', root(cond('created', 'gt', '2026-02-30'))],
    ['an injection attempt', root(cond('created', 'gt', "2026-01-01' OR 1=1 --"))],
    ['a list op', root(cond('created', 'in', ['2026-01-01']))],
    ['eq (not allowed on the field)', root(cond('created', 'eq', '2026-01-01'))],
  ])('rejects %s', (_, input) => {
    expect(validate(input)).toEqual(expect.any(String));
  });

  it('casts the bound value to timestamptz', () => {
    expect(compile(cond('created', 'gte', '2026-01-01T00:00:00Z'))).toEqual({
      sql: '((COALESCE(t."createdAt" >= CAST(:f0 AS timestamptz), false)))',
      params: { f0: '2026-01-01T00:00:00Z' },
    });
  });

  it('maps every comparison operator', () => {
    const sql = (op: string) => compile(cond('created', op, '2026-01-01'))?.sql;
    expect(sql('gt')).toContain(' > CAST');
    expect(sql('gte')).toContain(' >= CAST');
    expect(sql('lt')).toContain(' < CAST');
    expect(sql('lte')).toContain(' <= CAST');
  });
});

describe('utcDateField (timestamp without time zone column holding UTC)', () => {
  // Zone-less bounds are UTC wall-clock, zoned ones are converted to UTC: no session TimeZone is involved.
  const BOUND =
    "CASE WHEN CAST(:f0 AS text) ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN (CAST(:f0 AS timestamptz) AT TIME ZONE 'UTC') ELSE CAST(:f0 AS timestamp) END";

  it('compares against the bound converted to UTC wall-clock, never the session zone', () => {
    expect(compile(cond('utcCreated', 'gte', '2026-01-01T00:00:00Z'))).toEqual({
      sql: `((COALESCE(t."createdAt" >= ${BOUND}, false)))`,
      params: { f0: '2026-01-01T00:00:00Z' },
    });
  });

  it('never casts the bound to timestamptz without converting it to UTC', () => {
    const sql = compile(cond('utcCreated', 'lt', '2026-01-01'))?.sql ?? '';
    expect(sql).toContain("AT TIME ZONE 'UTC'");
    expect(sql).toContain('ELSE CAST(:f0 AS timestamp) END');
  });

  it('keeps the plain dateField (timestamptz column) unchanged', () => {
    expect(compile(cond('created', 'gte', '2026-01-01'))?.sql).not.toContain('AT TIME ZONE');
  });

  it('maps every comparison operator and validates like dateField', () => {
    const sql = (op: string) => compile(cond('utcCreated', op, '2026-01-01'))?.sql;
    expect(sql('gt')).toContain(' > CASE');
    expect(sql('gte')).toContain(' >= CASE');
    expect(sql('lt')).toContain(' < CASE');
    expect(sql('lte')).toContain(' <= CASE');
    expect(validate(root(cond('utcCreated', 'gt', 'yesterday')))).toEqual(expect.any(String));
    expect(validate(root(cond('utcCreated', 'gt', '2026-02-30')))).toEqual(expect.any(String));
    expect(validate(root(cond('utcCreated', 'gt', '2026-03-01T10:00:00+07:00')))).toBeNull();
  });
});

describe('filter limits and abuse resistance', () => {
  it('rejects a single group holding more conditions than the limit', () => {
    const conditions = Array.from({ length: FILTER_LIMITS.conditions + 1 }, () => cond('x', 'exists'));
    expect(validate(root({ logic: 'or', conditions }))).toContain('more than');
  });

  it('stops validating a huge group at the limit instead of walking it all', () => {
    const spy = jest.fn(() => true);
    const schema: FilterSchema<'x'> = { x: { ops: ['eq'], any: (p) => p, check: spy } };
    const conditions = Array.from({ length: 100_000 }, () => cond('x', 'eq', 'a'));
    expect(validateFilter(schema, root({ logic: 'or', conditions }))).toContain('more than');
    expect(spy.mock.calls.length).toBeLessThanOrEqual(FILTER_LIMITS.conditions + 1);
  });

  it('rejects a huge items array without validating every entry', () => {
    const spy = jest.fn(() => true);
    const schema: FilterSchema<'x'> = { x: { ops: ['eq'], any: (p) => p, check: spy } };
    const items = Array.from({ length: 100_000 }, () => cond('x', 'eq', 'a'));
    expect(validateFilter(schema, { logic: 'and', items })).toContain('more than');
    expect(spy.mock.calls.length).toBeLessThanOrEqual(FILTER_LIMITS.conditions + 1);
  });

  it('accepts exactly the condition limit', () => {
    const items = Array.from({ length: FILTER_LIMITS.conditions }, () => cond('x', 'exists'));
    expect(validate(root(...items))).toBeNull();
  });

  it.each(['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf'])(
    'rejects %s as a field',
    (field) => {
      expect(validate(root(cond(field, 'eq', 'a')))).toEqual(expect.any(String));
    },
  );

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('rejects %s as an op', (op) => {
    expect(validate(root(cond('x', op, 'a')))).toEqual(expect.any(String));
  });

  it('does not let an inherited "conditions" key turn a condition into a group', () => {
    const polluted = JSON.parse('{"logic":"and","items":[{"__proto__":{"conditions":[]},"field":"x","op":"eq","value":"a"}]}') as unknown;
    expect(validate(polluted)).toBeNull();
    expect(({} as Record<string, unknown>).conditions).toBeUndefined();
  });

  it('never touches Object.prototype, whatever the payload carries', () => {
    const payload = parseFilterParam('{"logic":"and","items":[{"field":"x","op":"eq","value":"a","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}]}');
    validate(payload);
    compileFilter(SCHEMA, payload as never, 'f');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects non-object conditions and non-array items', () => {
    expect(validate(root('x'))).toEqual(expect.any(String));
    expect(validate(root(null))).toEqual(expect.any(String));
    expect(validate(root([cond('x', 'eq', 'a')]))).toEqual(expect.any(String));
    expect(validate({ logic: 'and', items: 'x' })).toEqual(expect.any(String));
    expect(validate({ logic: 'and', items: { length: 1 } })).toEqual(expect.any(String));
  });

  it('rejects nested groups', () => {
    const nested = { logic: 'or', conditions: [{ logic: 'and', conditions: [cond('x', 'exists')] }] };
    expect(validate(root(nested))).toContain('cannot be nested');
  });

  it('parseFilterParam survives absurdly deep JSON without throwing', () => {
    const deep = '['.repeat(200_000) + ']'.repeat(200_000);
    expect(() => parseFilterParam(deep)).not.toThrow();
    expect(validate(parseFilterParam(deep))).toEqual(expect.any(String));
  });

  it('never puts a value into the SQL text', () => {
    const evil = "x'); DROP TABLE users; --";
    const r = compile(cond('x', 'eq', evil), cond('x', 'in', [evil]), cond('x', 'contains', evil));
    expect(r?.sql).not.toContain('DROP');
    expect(Object.values(r!.params)).toEqual(expect.arrayContaining([[evil]]));
  });
});

describe('checkFilterSchema', () => {
  it('reports ops that lack their SQL fragment', () => {
    const broken = {
      a: { ops: ['exists'], any: (p: string) => p },
      b: { ops: ['contains'], any: (p: string) => p },
      c: { ops: ['inSubnet'], any: (p: string) => p },
      d: { ops: ['gt'], any: (p: string) => p },
      e: { ops: ['eq'] },
    } as unknown as FilterSchema<string>;
    expect(checkFilterSchema(broken)).toEqual([
      expect.stringContaining('a'),
      expect.stringContaining('b'),
      expect.stringContaining('c'),
      expect.stringContaining('d'),
      expect.stringContaining('e'),
    ]);
  });

  it('passes a well-formed schema', () => {
    expect(checkFilterSchema(SCHEMA)).toEqual([]);
  });
});


describe('expensive conditions', () => {
  const HEAVY_SCHEMA: FilterSchema<'cheap' | 'sub' | 'text'> = {
    cheap: { ops: ['eq'], any: (p) => `t.cheap = ANY(${p})` },
    sub: { ops: ['eq', 'exists'], heavy: true, any: (p) => `EXISTS (SELECT 1 FROM s WHERE s.v = ANY(${p}))`, present: () => 'EXISTS (SELECT 1 FROM s)' },
    text: { ops: ['eq', 'contains'], heavy: ['contains'], any: (p) => `t.text = ANY(${p})`, like: (p) => `t.text ILIKE ${p}` },
  };
  const check = (input: unknown, extra: Parameters<typeof validateFilter>[2] = []) => validateFilter(HEAVY_SCHEMA, input, extra);
  const heavy = (n: number) => Array.from({ length: n }, () => cond('sub', 'eq', 'a'));

  it('exposes the cap', () => {
    expect(FILTER_LIMITS.heavy).toBe(6);
  });

  it('accepts up to the cap and rejects one more', () => {
    expect(check(root(...heavy(FILTER_LIMITS.heavy)))).toBeNull();
    expect(check(root(...heavy(FILTER_LIMITS.heavy + 1)))).toMatch(/more than 6 expensive conditions/);
  });

  it('counts per op: eq on a text field is cheap, contains is not', () => {
    const cheapText = Array.from({ length: 10 }, () => cond('text', 'eq', 'a'));
    expect(check(root(...cheapText))).toBeNull();
    const likes = Array.from({ length: 7 }, () => cond('text', 'contains', 'a'));
    expect(check(root(...likes))).toMatch(/expensive/);
  });

  it('counts the nullary ops of a heavy field and conditions inside groups', () => {
    const items = [cond('sub', 'exists'), { logic: 'or', conditions: heavy(FILTER_LIMITS.heavy) }];
    expect(check(root(...items))).toMatch(/expensive/);
  });

  it('does not count cheap conditions', () => {
    const cheap = Array.from({ length: 14 }, () => cond('cheap', 'eq', 'a'));
    expect(check(root(...heavy(FILTER_LIMITS.heavy), ...cheap))).toBeNull();
  });

  it('counts the extra (legacy) conditions on both caps', () => {
    const extra = [{ field: 'sub', op: 'in' as const, value: ['a'] }, { field: 'cheap', op: 'in' as const, value: ['a'] }];
    expect(check(root(...heavy(FILTER_LIMITS.heavy - 1)), extra)).toBeNull();
    expect(check(root(...heavy(FILTER_LIMITS.heavy)), extra)).toMatch(/expensive/);
    const cheap = Array.from({ length: FILTER_LIMITS.conditions - 1 }, () => cond('cheap', 'eq', 'a'));
    expect(check(root(...cheap), extra)).toMatch(/more than 20 conditions/);
    expect(check(root(...cheap.slice(1)), extra)).toBeNull();
  });

  it('bounds a tree whose items alone overflow once the extras are added', () => {
    const extra = Array.from({ length: 3 }, () => ({ field: 'cheap', op: 'in' as const, value: ['a'] }));
    const items = Array.from({ length: FILTER_LIMITS.conditions - 2 }, () => cond('cheap', 'eq', 'a'));
    expect(check(root(...items), extra)).toMatch(/more than 20 conditions/);
  });
});

describe('value text hygiene', () => {
  const textOf = (value: string) => validate(root(cond('x', 'eq', value)));

  it('keeps the NUL message', () => {
    expect(textOf('a\u0000b')).toBe('items[0].value must not contain NUL characters');
  });

  it.each([
    ['a C0 control', 'a\u0001b'],
    ['a newline', 'a\nb'],
    ['DEL', 'a\u007Fb'],
    ['a C1 control', 'a\u0085b'],
    ['U+2028', 'a\u2028b'],
    ['U+2029', 'a\u2029b'],
    ['a bidi override', 'a\u202Eb'],
    ['a bidi isolate', 'a\u2066b'],
    ['a lone surrogate', 'a\uD800b'],
  ])('rejects %s in a value', (_label, value) => {
    expect(textOf(value)).toBe('items[0].value must not contain control or bidirectional-override characters');
  });

  it('rejects them inside a list and a group too', () => {
    expect(validate(root(cond('x', 'in', ['ok', 'a\u202Eb'])))).toMatch(/must not contain control/);
    expect(validate(root({ logic: 'or', conditions: [cond('x', 'contains', 'a\u2028b')] }))).toMatch(/must not contain control/);
  });

  it.each([
    ['a tab', 'a\tb'],
    ['Vietnamese', 'Lỗ hổng bảo mật'],
    ['CJK', '日本語 中文'],
    ['an emoji ZWJ sequence', '👩\u200D👩\u200D👧\u200D👦'],
    ['a ZWNJ', 'می\u200Cخواهم'],
  ])('accepts %s in a value', (_label, value) => {
    expect(textOf(value)).toBeNull();
  });
});

describe('heavy weighting of list conditions', () => {
  const SCHEMA_W: FilterSchema<'sub' | 'text' | 'cheap'> = {
    sub: {
      ops: ['eq', 'neq', 'in', 'notIn', 'exists'],
      heavy: true,
      any: (p) => `EXISTS (SELECT 1 FROM s WHERE s.v = ANY(${p}))`,
      present: () => 'EXISTS (SELECT 1 FROM s)',
    },
    text: { ops: ['eq', 'in', 'contains'], heavy: ['contains'], any: (p) => `t.text = ANY(${p})`, like: (p) => `t.text ILIKE ${p}` },
    cheap: { ops: ['in'], any: (p) => `t.cheap = ANY(${p})` },
  };
  const values = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
  const weigh = (field: keyof typeof SCHEMA_W, op: string, value?: string | string[]) =>
    heavyWeight(SCHEMA_W[field], { op, value } as never);
  const check = (input: unknown, extra: Parameters<typeof validateFilter>[2] = []) => validateFilter(SCHEMA_W, input, extra);

  it('weighs a heavy list condition as 1 + floor(distinct values / 4)', () => {
    expect(weigh('sub', 'in', values(1))).toBe(1);
    expect(weigh('sub', 'in', values(3))).toBe(1);
    expect(weigh('sub', 'in', values(4))).toBe(2);
    expect(weigh('sub', 'notIn', values(7))).toBe(2);
    expect(weigh('sub', 'in', values(8))).toBe(3);
    expect(weigh('sub', 'in', values(20))).toBe(6);
    expect(weigh('sub', 'in', values(50))).toBe(13);
  });

  it('counts distinct values only', () => {
    expect(weigh('sub', 'in', ['a', 'a', 'a', 'a', 'a', 'a', 'a', 'a'])).toBe(1);
    expect(weigh('sub', 'in', ['a', 'b', 'a', 'b', 'c', 'd'])).toBe(2);
  });

  it('weighs non-list ops of a heavy field as 1, whatever the value', () => {
    expect(weigh('sub', 'eq', 'a')).toBe(1);
    expect(weigh('sub', 'neq', 'a')).toBe(1);
    expect(weigh('sub', 'exists')).toBe(1);
    expect(weigh('text', 'contains', 'a')).toBe(1);
  });

  it('weighs a cheap condition as 0, a list op of a cheap op on a partly heavy field too', () => {
    expect(weigh('cheap', 'in', values(50))).toBe(0);
    expect(weigh('text', 'in', values(50))).toBe(0);
    expect(weigh('text', 'eq', 'a')).toBe(0);
  });

  it('applies the weight to the cap of 6', () => {
    const inN = (n: number) => cond('sub', 'in', values(n));
    expect(check(root(inN(3), inN(3), inN(3), inN(3), inN(3), inN(3)))).toBeNull();
    expect(check(root(inN(4), inN(4), inN(4), inN(4), inN(4), inN(4)))).toMatch(/more than 6 expensive conditions/);
    expect(check(root(inN(4), inN(4), inN(4)))).toBeNull(); // 3 x 2 = 6
    expect(check(root(inN(4), inN(4), inN(4), inN(3)))).toMatch(/expensive/); // 7
  });

  it('lets one condition carry up to 23 distinct values and no more', () => {
    expect(check(root(cond('sub', 'in', values(23))))).toBeNull(); // 1 + 5 = 6
    expect(check(root(cond('sub', 'in', values(24))))).toMatch(/expensive/); // 1 + 6 = 7
    expect(check(root(cond('sub', 'in', values(50))))).toMatch(/expensive/);
  });

  it('does not weigh cheap lists', () => {
    expect(check(root(...Array.from({ length: 10 }, () => cond('cheap', 'in', values(50)))))).toBeNull();
  });

  it('weighs the extra (legacy) conditions too, and a group member like any other', () => {
    const extra = [{ field: 'sub', op: 'in' as const, value: values(8) }]; // 3
    expect(check(root(cond('sub', 'in', values(8))), extra)).toBeNull(); // 3 + 3
    expect(check(root(cond('sub', 'in', values(12))), extra)).toMatch(/expensive/); // 3 + 4
    expect(check(root({ logic: 'or', conditions: [cond('sub', 'in', values(12))] }), extra)).toMatch(/expensive/);
  });

  it('rejects extras that already exceed the cap, even with an empty tree', () => {
    const extra = [{ field: 'sub', op: 'in' as const, value: values(24) }]; // 7
    expect(check({ logic: 'and', items: [] }, extra)).toMatch(/expensive/);
  });
});
