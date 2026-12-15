import { JobStatus, ToolCategory } from '@/common/enums/enum';
import {
  checkFilterSchema,
  FILTER_LIMITS,
  isHeavyCondition,
  compileFilter,
} from '@/common/utils/filter-tree';
import { JOB_FILTER_SCHEMA, validateJobFilter } from './job-filter';

const cond = (field: string, op: string, value?: unknown) =>
  value === undefined ? { field, op } : { field, op, value };
const root = (...items: unknown[]) => ({ logic: 'and', items });
const compile = (...items: unknown[]) =>
  compileFilter(JOB_FILTER_SCHEMA, { logic: 'and', items } as never, 'jf');

describe('JOB_FILTER_SCHEMA', () => {
  it('has the SQL fragment every allowed op needs', () => {
    expect(checkFilterSchema(JOB_FILTER_SCHEMA)).toEqual([]);
  });

  it('exposes exactly the run-jobs fields', () => {
    expect(Object.keys(JOB_FILTER_SCHEMA).sort()).toEqual(
      ['category', 'error', 'host', 'service', 'status', 'tool', 'updated'].sort(),
    );
  });

  it.each([
    ['host', 'contains', true],
    ['host', 'notContains', true],
    ['host', 'eq', false],
    ['service', 'contains', true],
    ['service', 'notContains', true],
    ['service', 'in', false],
    ['error', 'eq', true],
    ['status', 'in', false],
    ['tool', 'eq', false],
    ['category', 'in', false],
    ['updated', 'gte', false],
  ] as const)('%s %s heavy=%s', (field, op, heavy) => {
    expect(isHeavyCondition(JOB_FILTER_SCHEMA[field], op)).toBe(heavy);
  });
});

describe('validateJobFilter', () => {
  it.each([
    ['status in', root(cond('status', 'in', [JobStatus.FAILED, JobStatus.CANCELLED]))],
    ['status neq', root(cond('status', 'neq', JobStatus.COMPLETED))],
    ['tool eq', root(cond('tool', 'eq', 'nuclei'))],
    ['tool exists', root(cond('tool', 'exists'))],
    ['tool missing', root(cond('tool', 'missing'))],
    ['host contains', root(cond('host', 'contains', 'example'))],
    ['host in', root(cond('host', 'in', ['a.example.com', 'b.example.com']))],
    ['service notContains', root(cond('service', 'notContains', ':8080'))],
    ['category in', root(cond('category', 'in', [ToolCategory.PORTS_SCANNER]))],
    ['error true', root(cond('error', 'eq', 'true'))],
    ['error false', root(cond('error', 'eq', 'false'))],
    ['updated gte date', root(cond('updated', 'gte', '2026-01-01'))],
    ['updated lt datetime', root(cond('updated', 'lt', '2026-01-01T10:20:30Z'))],
    [
      'or group',
      root({ logic: 'or', conditions: [cond('status', 'eq', 'failed'), cond('error', 'eq', 'true')] }),
    ],
  ])('accepts %s', (_, input) => {
    expect(validateJobFilter(input)).toBeNull();
  });

  it.each([
    ['unknown field', root(cond('priority', 'eq', '1'))],
    ['bad status value', root(cond('status', 'eq', 'running'))],
    ['bad category value', root(cond('category', 'eq', 'nope'))],
    ['contains on status', root(cond('status', 'contains', 'fail'))],
    ['gt on host', root(cond('host', 'gt', 'a'))],
    ['exists on host', root(cond('host', 'exists'))],
    ['error neq', root(cond('error', 'neq', 'true'))],
    ['error non-boolean', root(cond('error', 'eq', 'yes'))],
    ['updated eq', root(cond('updated', 'eq', '2026-01-01'))],
    ['updated bad date', root(cond('updated', 'gte', 'yesterday'))],
    ['updated impossible date', root(cond('updated', 'gte', '2026-02-30'))],
    ['value on exists', root(cond('tool', 'exists', 'x'))],
    ['not an object', 'status:failed'],
  ])('rejects %s', (_, input) => {
    expect(validateJobFilter(input)).toEqual(expect.any(String));
  });

  it('caps the expensive conditions per filter', () => {
    const heavy = Array.from({ length: FILTER_LIMITS.heavy + 1 }, (_, i) =>
      cond('host', 'contains', `h${i}`),
    );
    expect(validateJobFilter(root(...heavy))).toMatch(/expensive/);
  });
});

describe('compileFilter over JOB_FILTER_SCHEMA', () => {
  it('compiles status to an ANY over the job column with a bound array', () => {
    expect(compile(cond('status', 'in', ['failed', 'cancelled']))).toEqual({
      sql: '((COALESCE("job"."status" = ANY(:jf0), false)))',
      params: { jf0: ['failed', 'cancelled'] },
    });
  });

  it('negates category with a definite boolean', () => {
    const r = compile(cond('category', 'neq', ToolCategory.SUBDOMAINS));
    expect(r?.sql).toBe('(NOT COALESCE((COALESCE("job"."category" = ANY(:jf0), false)), false))');
    expect(r?.params).toEqual({ jf0: [ToolCategory.SUBDOMAINS] });
  });

  it('matches tool by tools.name and supports exists/missing', () => {
    expect(compile(cond('tool', 'eq', 'nuclei'))?.sql).toContain('"tools"."name"');
    expect(compile(cond('tool', 'exists'))?.sql).toBe('(("tools"."id" IS NOT NULL))');
    expect(compile(cond('tool', 'missing'))?.sql).toBe(
      '(NOT COALESCE(("tools"."id" IS NOT NULL), false))',
    );
  });

  it('compiles host and service to ILIKE on the joined value, escaping wildcards', () => {
    const host = compile(cond('host', 'contains', '50%_x'));
    expect(host?.sql).toContain('"assets"."value" ILIKE :jf0');
    expect(host?.params).toEqual({ jf0: '%50\\%\\_x%' });
    const service = compile(cond('service', 'notContains', ':80'));
    expect(service?.sql).toContain('"assetServices"."value" ILIKE :jf0');
    expect(service?.sql.startsWith('(NOT COALESCE(')).toBe(true);
  });

  it('compiles error to an EXISTS over job_error_log keyed by the job', () => {
    const yes = compile(cond('error', 'eq', 'true'));
    expect(yes?.sql).toContain('EXISTS (SELECT 1 FROM "job_error_log"');
    expect(yes?.sql).toContain('"job"."id"');
    expect(yes?.params).toEqual({ jf0: ['true'] });
    expect(yes?.sql).toContain('= ANY(CAST(:jf0 AS text[]))');
  });

  it('compiles updated as a UTC-wall-clock timestamp comparison on job.updatedAt', () => {
    const r = compile(cond('updated', 'lte', '2026-01-31T10:00:00Z'));
    expect(r?.sql).toContain('"job"."updatedAt" <=');
    expect(r?.params).toEqual({ jf0: '2026-01-31T10:00:00Z' });
  });

  it('never puts a value into the SQL text', () => {
    const r = compile(
      cond('host', 'eq', "x'; DROP TABLE jobs;--"),
      cond('tool', 'in', ["a' OR '1'='1"]),
    );
    expect(r?.sql).not.toMatch(/DROP|OR '1'/);
    expect(Object.values(r?.params ?? {}).flat()).toContain("x'; DROP TABLE jobs;--");
  });
});
