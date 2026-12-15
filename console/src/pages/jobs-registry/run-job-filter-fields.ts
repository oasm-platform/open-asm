import type { FieldConfig } from '@/components/filter-bar';

// Mirrors core-api job-filter.ts JOB_FILTER_SCHEMA (ops, values and `heavy`). A change on either side has to touch both.
const TEXT_OPS = ['eq', 'neq', 'contains', 'notContains', 'in', 'notIn'] as const;
const SET_OPS = ['eq', 'neq', 'in', 'notIn'] as const;
// Leading-wildcard ILIKE (a scan, no index): the contains ops of a text field; the field is heavy for these only.
const LIKE_OPS = ['contains', 'notContains'] as const;
const DATE_OPS = ['gt', 'gte', 'lt', 'lte'] as const;

export const JOB_FILTER_STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'cancelled', 'skipped'] as const;
export const JOB_FILTER_CATEGORIES = ['subdomains', 'http_probe', 'ports_scanner', 'vulnerabilities', 'screenshot', 'url_discovery'] as const;

/** `suggest.id` of the fields whose values come from the run itself (see useRunJobSuggestions). */
export const SUGGEST_RUN_TOOLS = 'run-tools';

/**
 * The `q` qualifiers of a run's job list. A constant: the filter state keys its parse caches on the array identity,
 * and `labelKey` is translated where it is shown.
 */
export const RUN_JOB_FIELDS: readonly FieldConfig[] = [
  {
    key: 'status',
    qualifier: 'status',
    type: 'enum',
    operators: SET_OPS,
    enumValues: JOB_FILTER_STATUSES,
    nullable: false,
    isFlags: [
      { name: 'failed', value: 'failed' },
      { name: 'completed', value: 'completed' },
      { name: 'pending', value: 'pending' },
      { name: 'running', value: 'in_progress' },
    ],
    labelKey: 'jobsRegistry.run.filter.status',
  },
  {
    key: 'tool',
    qualifier: 'tool',
    type: 'text',
    operators: SET_OPS,
    nullable: true,
    suggest: { kind: 'remote', id: SUGGEST_RUN_TOOLS },
    labelKey: 'jobsRegistry.run.filter.tool',
  },
  {
    key: 'host',
    qualifier: 'host',
    type: 'text',
    lowercase: true,
    operators: TEXT_OPS,
    heavy: LIKE_OPS,
    nullable: false,
    labelKey: 'jobsRegistry.run.filter.host',
  },
  {
    key: 'service',
    qualifier: 'service',
    type: 'text',
    lowercase: true,
    operators: TEXT_OPS,
    heavy: LIKE_OPS,
    nullable: false,
    labelKey: 'jobsRegistry.run.filter.service',
  },
  {
    key: 'category',
    qualifier: 'category',
    type: 'enum',
    operators: SET_OPS,
    enumValues: JOB_FILTER_CATEGORIES,
    nullable: false,
    labelKey: 'jobsRegistry.run.filter.category',
  },
  // At least one error log (`is:errored`); `-is:errored` is every job without one.
  {
    key: 'error',
    qualifier: 'error',
    type: 'boolean',
    operators: ['eq'],
    nullable: false,
    heavy: true,
    isFlags: [{ name: 'errored' }],
    labelKey: 'jobsRegistry.run.filter.error',
  },
  { key: 'updated', qualifier: 'updated', type: 'date', operators: DATE_OPS, nullable: false, labelKey: 'jobsRegistry.run.filter.updated' },
];
