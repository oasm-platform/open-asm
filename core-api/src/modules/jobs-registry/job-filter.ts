import { JobStatus, ToolCategory } from '@/common/enums/enum';
import {
  compileFilter,
  IsFilterTree,
  utcDateField,
  validateFilter,
  type FilterFieldSpec,
  type FilterSchema,
  type FilterTree,
} from '@/common/utils/filter-tree';

export type JobFilterField =
  | 'status' | 'tool' | 'host' | 'service' | 'category' | 'error' | 'updated';
export type JobFilter = FilterTree<JobFilterField>;

// Aliases come from JobHistoryQueryService.getRunJobs' query builder.
const JOB = '"job"';
// Nullable columns are COALESCEd so neq/notIn still match rows where the column is NULL.
const scalar = (col: string): Pick<FilterFieldSpec, 'any' | 'like'> => ({
  any: (p) => `COALESCE(${col} = ANY(${p}), false)`,
  like: (p) => `COALESCE(${col} ILIKE ${p}, false)`,
});

// Leading-wildcard ILIKE (a scan, no index): the contains ops of a text field.
const LIKE_OPS = ['contains', 'notContains'] as const;
const PRESENCE = ['exists', 'missing'] as const;
const TEXT_OPS = ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'] as const;
const SET_OPS = ['eq', 'neq', 'in', 'notIn'] as const;
const DATE_OPS = ['gt', 'gte', 'lt', 'lte'] as const;
const STATUSES = new Set<string>(Object.values(JobStatus));
const CATEGORIES = new Set<string>(Object.values(ToolCategory));

export const JOB_FILTER_SCHEMA: FilterSchema<JobFilterField> = {
  status: { ops: SET_OPS, check: (v) => STATUSES.has(v), ...scalar(`${JOB}."status"`) },
  // Tool slug. A job whose tool row is gone has no tool (the join is a LEFT one).
  tool: { ops: [...SET_OPS, ...PRESENCE], ...scalar('"tools"."name"'), present: () => '"tools"."id" IS NOT NULL' },
  // Same value the list shows as the job's asset.
  host: { ops: TEXT_OPS, heavy: LIKE_OPS, ...scalar('"assets"."value"') },
  // Same value the list shows as the job's service.
  service: { ops: TEXT_OPS, heavy: LIKE_OPS, ...scalar('"assetServices"."value"') },
  category: { ops: SET_OPS, check: (v) => CATEGORIES.has(v), ...scalar(`${JOB}."category"`) },
  // "The job has at least one error log" (true) or none (false).
  error: {
    ops: ['eq'],
    heavy: true, // correlated EXISTS over job_error_log
    check: (v) => v === 'true' || v === 'false',
    any: (p) =>
      `COALESCE(EXISTS (SELECT 1 FROM "job_error_log" "jel" WHERE "jel"."jobId" = ${JOB}."id") = ('true' = ANY(CAST(${p} AS text[]))), false)`,
  },
  // `jobs.updatedAt` is a timestamp without time zone holding UTC wall-clock time.
  updated: { ops: DATE_OPS, ...utcDateField(`${JOB}."updatedAt"`) },
};

export const validateJobFilter = (input: unknown) =>
  validateFilter(JOB_FILTER_SCHEMA, input);

export const IsJobFilter = () => IsFilterTree(JOB_FILTER_SCHEMA);

export const compileJobFilter = (filter: JobFilter, prefix: string) =>
  compileFilter(JOB_FILTER_SCHEMA, filter, prefix);
