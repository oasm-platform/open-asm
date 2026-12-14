import { describe, expect, it } from 'vitest';
import { parseQuery } from '@/components/filter-bar';
import { FILTER_LIMITS } from '@/components/filter-builder/filter-model';
import { ASSET_FILTER_FIELDS } from './asset-filter-fields';
import { drillDownParams } from './drill-down';

const NOW = new Date('2026-12-13T10:00:00.000Z');
const state = (q: string) => {
  const parsed = parseQuery(q, ASSET_FILTER_FIELDS, NOW);
  return { filter: parsed.filter, text: parsed.text };
};
const tree = (result: ReturnType<typeof drillDownParams>) => (result.params.filter ? JSON.parse(result.params.filter) : undefined);

describe('drillDownParams', () => {
  it('asks for the row alone when nothing is filtered, as a one condition tree', () => {
    const result = drillDownParams(state(''), ASSET_FILTER_FIELDS, { field: 'port', value: '443' }, 't-1');
    expect(result).toEqual({
      blocked: undefined,
      params: { targetIds: ['t-1'], value: undefined, filter: JSON.stringify({ logic: 'and', items: [{ field: 'port', op: 'eq', value: '443' }] }) },
    });
  });

  it('ANDs the row into the active query, so the sub table agrees with the parent count', () => {
    const result = drillDownParams(state('tag:prod login'), ASSET_FILTER_FIELDS, { field: 'port', value: '443' }, undefined);
    expect(tree(result)).toEqual({
      logic: 'and',
      items: [
        { field: 'tag', op: 'eq', value: 'prod' },
        { field: 'port', op: 'eq', value: '443' },
      ],
    });
    expect(result.params.value).toBe('login');
    expect(result.params.targetIds).toBeUndefined();
    expect(result.blocked).toBeUndefined();
  });

  it('carries no legacy row array (those count against the caps next to the tree)', () => {
    const result = drillDownParams(state('tag:prod'), ASSET_FILTER_FIELDS, { field: 'host', value: 'a.com' }, undefined);
    expect(Object.keys(result.params).sort()).toEqual(['filter', 'targetIds', 'value']);
  });

  it('distributes the row over an OR tree', () => {
    const or = { logic: 'or' as const, items: [{ field: 'tag', op: 'eq' as const, value: 'a' }, { field: 'tag', op: 'eq' as const, value: 'b' }] };
    const result = drillDownParams({ filter: or, text: '' }, ASSET_FILTER_FIELDS, { field: 'port', value: '80' }, undefined);
    expect(tree(result)).toEqual({
      logic: 'or',
      items: [
        { logic: 'and', conditions: [{ field: 'tag', op: 'eq', value: 'a' }, { field: 'port', op: 'eq', value: '80' }] },
        { logic: 'and', conditions: [{ field: 'tag', op: 'eq', value: 'b' }, { field: 'port', op: 'eq', value: '80' }] },
      ],
    });
  });

  it('is blocked, with no request, when the row pushes the query over the expensive cap', () => {
    // six heavy conditions already: one more heavy row term (an IP) is over the cap of the server
    const q = 'tag:a tag:b tech:c tech:d url:e url:f';
    const result = drillDownParams(state(q), ASSET_FILTER_FIELDS, { field: 'ip', value: '10.0.0.1' }, undefined);
    expect(result.blocked).toBe('too-heavy');
    expect(result.params.filter).toBeUndefined();
  });

  it('does not block on a cheap row term (a port is a plain comparison)', () => {
    const q = 'tag:a tag:b tech:c tech:d url:e url:f';
    expect(drillDownParams(state(q), ASSET_FILTER_FIELDS, { field: 'port', value: '443' }, undefined).blocked).toBeUndefined();
  });

  it('is blocked when the row would exceed the condition cap', () => {
    const items = Array.from({ length: FILTER_LIMITS.conditions }, (_, i) => ({ field: 'port', op: 'eq' as const, value: String(1000 + i) }));
    const result = drillDownParams({ filter: { logic: 'and', items }, text: '' }, ASSET_FILTER_FIELDS, { field: 'host', value: 'a.com' }, undefined);
    expect(result.blocked).toBe('too-many');
    expect(result.params.filter).toBeUndefined();
  });

  it('asks for the target only when the page is scoped to one', () => {
    expect(drillDownParams(state(''), ASSET_FILTER_FIELDS, { field: 'url', value: 'https://a.com' }, 't-9').params.targetIds).toEqual(['t-9']);
  });
});
