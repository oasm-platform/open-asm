import { describe, expect, it } from 'vitest';
import { canonicalEnumValue, findFieldByKey, findFieldByQualifier, heavyWeight, indexFields, staticSuggestions, totalHeavyWeight, validateRegistry, type FieldConfig } from './field-registry';
import type { FilterCondition } from '../filter-builder/filter-model';
import { TEST_FIELDS } from './test-fields';

describe('field registry', () => {
  it('the shared test registry is valid', () => {
    expect(validateRegistry(TEST_FIELDS)).toEqual([]);
  });
  it('looks fields up by qualifier, alias (case-insensitive) and key', () => {
    expect(findFieldByQualifier(TEST_FIELDS, 'Status-Code')?.key).toBe('statusCode');
    expect(findFieldByQualifier(TEST_FIELDS, 'sev')?.key).toBe('severity');
    expect(findFieldByKey(TEST_FIELDS, 'discoveredBy')?.qualifier).toBe('discovered-by');
    expect(findFieldByQualifier(TEST_FIELDS, 'nope')).toBeUndefined();
  });
  it('matches enum values case-insensitively to the canonical spelling', () => {
    const severity = findFieldByKey(TEST_FIELDS, 'severity')!;
    expect(canonicalEnumValue(TEST_FIELDS, severity, 'CRITICAL')).toBe('critical');
    expect(canonicalEnumValue(TEST_FIELDS, severity, 'nope')).toBeUndefined();
  });
  it('treats prototype keys as plain misses', () => {
    expect(findFieldByQualifier(TEST_FIELDS, '__proto__')).toBeUndefined();
    expect(findFieldByQualifier(TEST_FIELDS, 'constructor')).toBeUndefined();
    expect(indexFields(TEST_FIELDS).flags.get('toString')).toBeUndefined();
  });
  it('caches the index per registry array', () => {
    expect(indexFields(TEST_FIELDS)).toBe(indexFields(TEST_FIELDS));
  });
  it('reports bad registries', () => {
    const base: FieldConfig = { key: 'a', qualifier: 'a', type: 'text', operators: ['eq'], nullable: false, labelKey: 'x' };
    expect(validateRegistry([base, { ...base, key: 'b' }])[0]).toMatch(/already used/);
    expect(validateRegistry([{ ...base, qualifier: 'has' }])[0]).toMatch(/reserved/);
    expect(validateRegistry([{ ...base, qualifier: 'Bad Name' }])[0]).toMatch(/must match/);
    expect(validateRegistry([{ ...base, type: 'enum' }])[0]).toMatch(/enumValues/);
    expect(validateRegistry([{ ...base, isFlags: [{ name: 'x' }] }])[0]).toMatch(/boolean or enum/);
  });
  it('lists static suggestions from enum values or a static source', () => {
    expect(staticSuggestions(findFieldByKey(TEST_FIELDS, 'status')!).map((o) => o.value)).toEqual(['open', 'closed', 'fixed']);
    expect(staticSuggestions({ key: 'a', qualifier: 'a', type: 'text', operators: ['eq'], nullable: false, labelKey: 'x', suggest: { kind: 'static', values: ['p', 'q'] } })).toEqual([
      { value: 'p', label: 'p' }, { value: 'q', label: 'q' },
    ]);
    expect(staticSuggestions(findFieldByKey(TEST_FIELDS, 'host')!)).toEqual([]);
  });
});

describe('heavyWeight', () => {
  const field = (heavy: FieldConfig['heavy']): FieldConfig => ({ key: 'f', qualifier: 'f', type: 'text', operators: ['eq', 'in', 'notIn', 'inSubnet', 'contains', 'exists'], nullable: true, heavy, labelKey: 'x' });
  const values = (n: number): string[] => Array.from({ length: n }, (_, i) => `v${i}`);
  const cond = (op: FilterCondition['op'], value: FilterCondition['value']) => ({ op, value });

  it('weighs a cheap condition 0, whatever its values', () => {
    expect(heavyWeight(undefined, cond('eq', 'x'))).toBe(0);
    expect(heavyWeight(field(undefined), cond('in', values(40)))).toBe(0);
    expect(heavyWeight(field(['contains']), cond('eq', 'x'))).toBe(0);
    expect(heavyWeight(field(['contains']), cond('in', values(40)))).toBe(0);
    expect(heavyWeight(field(false), cond('eq', 'x'))).toBe(0);
  });
  it('weighs a heavy single-value condition 1, presence included when the whole field is heavy', () => {
    expect(heavyWeight(field(true), cond('eq', 'x'))).toBe(1);
    expect(heavyWeight(field(true), cond('exists', ''))).toBe(1);
    expect(heavyWeight(field(['contains']), cond('contains', 'x'))).toBe(1);
  });
  it('weighs a heavy list 1 + floor(distinct values / 4)', () => {
    const weights = [1, 3, 4, 7, 8, 11, 12, 15, 16, 19, 20, 23, 24, 50].map((n) => heavyWeight(field(true), cond('in', values(n))));
    expect(weights).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 13]);
  });
  it('weighs notIn and inSubnet like in, and a list that is only a scalar as 1', () => {
    expect(heavyWeight(field(true), cond('notIn', values(8)))).toBe(3);
    expect(heavyWeight(field(true), cond('inSubnet', values(8)))).toBe(3);
    expect(heavyWeight(field(true), cond('in', 'single'))).toBe(1);
  });
  it('counts distinct values only, like the server', () => {
    expect(heavyWeight(field(true), cond('in', ['a', 'a', 'a', 'a', 'a', 'a', 'a', 'a']))).toBe(1);
    expect(heavyWeight(field(true), cond('in', [...values(3), ...values(3)]))).toBe(1);
  });
  it('sums the weights of conditions, an unknown field weighing nothing', () => {
    const fields: FieldConfig[] = [{ ...field(true), key: 'h' }, { ...field(undefined), key: 'c', qualifier: 'c' }];
    const conditions: FilterCondition[] = [
      { field: 'h', op: 'in', value: values(8) },
      { field: 'h', op: 'eq', value: 'x' },
      { field: 'c', op: 'in', value: values(40) },
      { field: 'nope', op: 'eq', value: 'x' },
    ];
    expect(totalHeavyWeight(conditions, fields)).toBe(4);
  });
});
