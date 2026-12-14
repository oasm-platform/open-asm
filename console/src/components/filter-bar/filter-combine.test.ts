import { describe, expect, it } from 'vitest';
import { countConditions, type Filter, type FilterCondition } from '../filter-builder/filter-model';
import type { FieldConfig } from './field-registry';
import { combineFilters } from './filter-combine';

const c = (field: string, value = 'x'): FilterCondition => ({ field, op: 'eq', value });
const and = (...items: Filter['items']): Filter => ({ logic: 'and', items });
const or = (...items: Filter['items']): Filter => ({ logic: 'or', items });

const field = (key: string, heavy?: FieldConfig['heavy']): FieldConfig => ({
  key,
  qualifier: key,
  type: 'text',
  operators: ['eq', 'contains', 'exists', 'missing'],
  nullable: true,
  heavy,
  labelKey: key,
});
// h* are expensive for every op, l* only for contains, the rest are cheap.
const FIELDS: FieldConfig[] = [
  ...Array.from({ length: 10 }, (_, i) => field(`h${i}`, true)),
  ...Array.from({ length: 4 }, (_, i) => field(`l${i}`, ['contains'])),
  field('cheap'),
];
// h<from>..h<to-1>: expensive conditions
const heavy = (from: number, to: number): FilterCondition[] => Array.from({ length: to - from }, (_, i) => c(`h${from + i}`));
const ok = (filter: Filter | undefined) => ({ filter, overflow: false, tooHeavy: false });

describe('combineFilters', () => {
  it('returns the other side when one is empty', () => {
    expect(combineFilters(undefined, undefined, FIELDS)).toEqual(ok(undefined));
    expect(combineFilters(and(), or(c('a')), FIELDS)).toEqual(ok(or(c('a'))));
    expect(combineFilters(or(c('a'), c('b')), undefined, FIELDS).filter).toEqual(or(c('a'), c('b')));
  });

  it('concatenates two AND filters', () => {
    expect(combineFilters(and(c('a')), and(c('b')), FIELDS).filter).toEqual(and(c('a'), c('b')));
  });

  it('treats a one-item OR as AND', () => {
    expect(combineFilters(or(c('a')), and(c('b')), FIELDS).filter).toEqual(and(c('a'), c('b')));
  });

  it('distributes an OR tree over the query conditions', () => {
    const advanced = or(c('a'), { logic: 'and', conditions: [c('b'), c('c')] }, { logic: 'or', conditions: [c('d'), c('e')] });
    const { filter } = combineFilters(advanced, and(c('q1'), c('q2')), FIELDS);
    expect(filter).toEqual(
      or(
        { logic: 'and', conditions: [c('a'), c('q1'), c('q2')] },
        { logic: 'and', conditions: [c('b'), c('c'), c('q1'), c('q2')] },
        { logic: 'and', conditions: [c('d'), c('q1'), c('q2')] },
        { logic: 'and', conditions: [c('e'), c('q1'), c('q2')] },
      ),
    );
  });

  it('reports overflow instead of producing an oversized filter', () => {
    const many = and(...Array.from({ length: 8 }, (_, i) => c(`q${i}`)));
    const advanced = or(...Array.from({ length: 4 }, (_, i) => c(`a${i}`)));
    const result = combineFilters(advanced, many, FIELDS);
    expect(result).toEqual({ filter: undefined, overflow: true, tooHeavy: false });
    expect(countConditions(and(...many.items, ...advanced.items))).toBe(12);
  });
});

describe('combineFilters: expensive conditions', () => {
  it('counts them across the advanced tree and the query: 6 pass, 7 do not', () => {
    expect(combineFilters(and(...heavy(0, 3)), and(...heavy(3, 6)), FIELDS)).toMatchObject({ overflow: false, tooHeavy: false });
    expect(combineFilters(and(...heavy(0, 3)), and(...heavy(3, 7)), FIELDS)).toEqual({ filter: undefined, overflow: false, tooHeavy: true });
  });

  it('counts an advanced tree on its own when there is no query', () => {
    expect(combineFilters(and(...heavy(0, 6)), undefined, FIELDS)).toMatchObject({ tooHeavy: false });
    expect(combineFilters(and(...heavy(0, 7)), undefined, FIELDS)).toEqual({ filter: undefined, overflow: false, tooHeavy: true });
  });

  it('counts the conditions inside groups', () => {
    const advanced = and({ logic: 'or', conditions: heavy(0, 4) }, { logic: 'and', conditions: heavy(4, 7) });
    expect(combineFilters(advanced, undefined, FIELDS).tooHeavy).toBe(true);
  });

  it('counts a distributed query condition once per OR branch, as the server sees the product', () => {
    // 4 branches, each ANDed with 2 expensive query conditions: 8 in the product, though only 2 were typed.
    const four = or(c('cheap', '1'), c('cheap', '2'), c('cheap', '3'), c('cheap', '4'));
    expect(combineFilters(four, and(...heavy(0, 2)), FIELDS)).toEqual({ filter: undefined, overflow: false, tooHeavy: true });
    const three = or(c('cheap', '1'), c('cheap', '2'), c('cheap', '3'));
    expect(combineFilters(three, and(...heavy(0, 2)), FIELDS).tooHeavy).toBe(false);
  });

  it('applies a per-op heavy list only to the listed ops, and a true flag to exists / missing too', () => {
    const eqs = Array.from({ length: 7 }, (_, i): FilterCondition => ({ field: `l${i % 4}`, op: 'eq', value: String(i) }));
    expect(combineFilters(and(...eqs), undefined, FIELDS).tooHeavy).toBe(false); // eq is cheap on l*
    const contains = eqs.map((x): FilterCondition => ({ ...x, op: 'contains' }));
    expect(combineFilters(and(...contains), undefined, FIELDS).tooHeavy).toBe(true);
    const presence = Array.from({ length: 7 }, (_, i): FilterCondition => ({ field: `h${i}`, op: i % 2 ? 'exists' : 'missing', value: '' }));
    expect(combineFilters(and(...presence), undefined, FIELDS).tooHeavy).toBe(true);
  });

  it('ignores conditions on unknown fields', () => {
    expect(combineFilters(and(...Array.from({ length: 9 }, (_, i) => c(`unknown${i}`))), undefined, FIELDS).tooHeavy).toBe(false);
  });
});

describe('combineFilters: weights', () => {
  const list = (field: string, n: number): FilterCondition => ({ field, op: 'in', value: Array.from({ length: n }, (_, i) => `v${i}`) });

  it('weighs a heavy list by its values: 23 pass, 24 do not', () => {
    expect(combineFilters(and(list('h0', 23)), undefined, FIELDS).tooHeavy).toBe(false);
    expect(combineFilters(and(list('h0', 24)), undefined, FIELDS)).toEqual({ filter: undefined, overflow: false, tooHeavy: true });
  });

  it('adds the weight of lists across the advanced tree and the query', () => {
    // 3 + 3 = 6 passes, one more heavy condition does not.
    expect(combineFilters(and(list('h0', 8)), and(list('h1', 8)), FIELDS).tooHeavy).toBe(false);
    expect(combineFilters(and(list('h0', 8)), and(list('h1', 8), ...heavy(2, 3)), FIELDS).tooHeavy).toBe(true);
  });

  it('weighs a list on a per-op heavy field 0 unless its op is heavy', () => {
    expect(combineFilters(and(list('l0', 40), list('l1', 40)), undefined, FIELDS).tooHeavy).toBe(false);
  });

  it('counts the weight of a distributed list once per OR branch', () => {
    // The query list weighs 3; ANDed into 2 branches it weighs 6 in the product: fine. Into 3 branches: 9.
    const two = or(c('cheap', '1'), c('cheap', '2'));
    expect(combineFilters(two, and(list('h0', 8)), FIELDS).tooHeavy).toBe(false);
    const three = or(c('cheap', '1'), c('cheap', '2'), c('cheap', '3'));
    expect(combineFilters(three, and(list('h0', 8)), FIELDS)).toEqual({ filter: undefined, overflow: false, tooHeavy: true });
    // An OR branch holding a heavy list of its own adds to the query's.
    const branch = or(list('h1', 4), c('cheap', '2'));
    expect(combineFilters(branch, and(list('h0', 4)), FIELDS).tooHeavy).toBe(false); // (2 + 2) + (0 + 2)
    expect(combineFilters(branch, and(list('h0', 12)), FIELDS).tooHeavy).toBe(true); // (2 + 4) + (0 + 4)
  });
});

describe('combineFilters: free text', () => {
  const text = { textHeavy: 1, textConditions: 1 };

  it('counts the text once next to the tree, as one expensive condition', () => {
    expect(combineFilters(and(...heavy(0, 5)), undefined, FIELDS, text, true).tooHeavy).toBe(false);
    expect(combineFilters(and(...heavy(0, 6)), undefined, FIELDS, text, true)).toEqual({ filter: undefined, overflow: false, tooHeavy: true });
    expect(combineFilters(and(...heavy(0, 3)), and(...heavy(3, 6)), FIELDS, text, true).tooHeavy).toBe(true);
    expect(combineFilters(and(...heavy(0, 3)), and(...heavy(3, 5)), FIELDS, text, true).tooHeavy).toBe(false);
  });

  it('counts nothing when the query holds no text, or the page adds nothing', () => {
    expect(combineFilters(and(...heavy(0, 6)), undefined, FIELDS, text, false).tooHeavy).toBe(false);
    expect(combineFilters(and(...heavy(0, 6)), undefined, FIELDS, {}, true).tooHeavy).toBe(false);
    expect(combineFilters(and(...heavy(0, 6)), undefined, FIELDS).tooHeavy).toBe(false);
  });

  it('counts the text once, not once per OR branch', () => {
    // 3 branches x 1 query-side heavy = 3, plus the text once = 4.
    const three = or(c('cheap', '1'), c('cheap', '2'), c('cheap', '3'));
    expect(combineFilters(three, and(c('h0')), FIELDS, text, true).tooHeavy).toBe(false);
    expect(combineFilters(three, and(c('h0'), c('h1')), FIELDS, text, true).tooHeavy).toBe(true); // 6 + 1
  });

  it('counts the text as one condition against the condition cap', () => {
    const twenty = and(...Array.from({ length: 20 }, (_, i) => c(`a${i}`)));
    expect(combineFilters(twenty, undefined, FIELDS, text, true)).toEqual({ filter: undefined, overflow: true, tooHeavy: false });
    expect(combineFilters(twenty, undefined, FIELDS, text, false).overflow).toBe(false);
    const nineteen = and(...Array.from({ length: 19 }, (_, i) => c(`a${i}`)));
    expect(combineFilters(nineteen, undefined, FIELDS, text, true).overflow).toBe(false);
  });
});

describe('combineFilters: context conditions', () => {
  const context = { contextConditions: 1 };
  const twenty = and(...Array.from({ length: 20 }, (_, i) => c(`a${i}`)));
  const nineteen = and(...Array.from({ length: 19 }, (_, i) => c(`a${i}`)));

  it('counts them against the condition cap whether or not the query holds text', () => {
    expect(combineFilters(twenty, undefined, FIELDS, context, false)).toEqual({ filter: undefined, overflow: true, tooHeavy: false });
    expect(combineFilters(twenty, undefined, FIELDS, context, true).overflow).toBe(true);
    expect(combineFilters(nineteen, undefined, FIELDS, context, false).overflow).toBe(false);
    expect(combineFilters(twenty, undefined, FIELDS, {}, false).overflow).toBe(false);
    expect(combineFilters(twenty, undefined, FIELDS, { contextConditions: 0 }, false).overflow).toBe(false);
  });

  it('adds to the text: 18 conditions + text + context = 20', () => {
    const both = { textHeavy: 1, textConditions: 1, contextConditions: 1 };
    const eighteen = and(...Array.from({ length: 18 }, (_, i) => c(`a${i}`)));
    expect(combineFilters(eighteen, undefined, FIELDS, both, true).overflow).toBe(false);
    expect(combineFilters(nineteen, undefined, FIELDS, both, true).overflow).toBe(true);
    expect(combineFilters(nineteen, undefined, FIELDS, both, false).overflow).toBe(false);
  });

  it('weighs nothing expensive', () => {
    expect(combineFilters(and(...heavy(0, 6)), undefined, FIELDS, context, false).tooHeavy).toBe(false);
  });

  it('counts for the product of an OR tree with a query too', () => {
    // (a OR b) AND 17 query conditions = 2 branches x 18 = 36 > 20 regardless; 9 -> 2 x 10 = 20, plus the context = 21.
    const two = or(c('x1'), c('x2'));
    const query = (n: number) => and(...Array.from({ length: n }, (_, i) => c(`q${i}`)));
    expect(combineFilters(two, query(9), FIELDS, {}, false).overflow).toBe(false);
    expect(combineFilters(two, query(9), FIELDS, context, false).overflow).toBe(true);
  });
});
