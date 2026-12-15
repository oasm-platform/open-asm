import { describe, expect, it } from 'vitest';
import { isHeavyCondition, validateRegistry } from '@/components/filter-bar/field-registry';
import { parseQuery } from '@/components/filter-bar/query-language';
import { RUN_JOB_FIELDS } from './run-job-filter-fields';

const NOW = new Date('2026-12-13T10:00:00.000Z');
const parse = (q: string) => parseQuery(q, RUN_JOB_FIELDS, NOW);

describe('RUN_JOB_FIELDS', () => {
  it('is a valid registry', () => {
    expect(validateRegistry(RUN_JOB_FIELDS)).toEqual([]);
  });

  it('parses a tool, a status list and a flag into one AND tree', () => {
    const { filter, errors } = parse('tool:nuclei status:failed,cancelled is:errored');
    expect(errors).toEqual([]);
    expect(filter?.logic).toBe('and');
    expect(filter?.items).toEqual([
      expect.objectContaining({ field: 'tool', op: 'eq', value: 'nuclei' }),
      expect.objectContaining({ field: 'status', op: 'in', value: ['failed', 'cancelled'] }),
      expect.objectContaining({ field: 'error', op: 'eq', value: 'true' }),
    ]);
  });

  it('rejects a status the API does not know', () => {
    expect(parse('status:exploded').errors.length).toBeGreaterThan(0);
  });

  it('counts only the contains ops of host as expensive', () => {
    const host = RUN_JOB_FIELDS.find((f) => f.key === 'host');
    expect(isHeavyCondition(host, 'eq')).toBe(false);
    expect(isHeavyCondition(host, 'contains')).toBe(true);
  });
});
