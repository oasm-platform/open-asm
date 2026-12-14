import { z } from 'zod';

export interface TableSearchDefaults {
  page: number;
  pageSize: number;
  sortBy: string;
  sortOrder: 'ASC' | 'DESC';
  /** Legacy free-text param; new code uses `q` (see components/filter-bar). */
  filter: string;
  /** GitHub-style query. Put the filter bar's default query here (e.g. 'status:open') so it stays out of the URL. */
  q: string;
}

/**
 * A `q` search value as text. The router JSON-parses a value in the address bar, so `?q=123` arrives as a number,
 * `?q=true` as a boolean and `?q="foo"` as the string `foo`; `[]`, `{}` and `null` are no query at all. The text is
 * therefore only exact for what the router wrote itself (it stringifies a `q` that would parse as JSON, so links the
 * app writes round-trip): a URL typed or written by something else loses its spelling, e.g. `?q=1.50` reads as
 * `1.5` and `?q="foo"` as `foo`.
 */
export function normalizeQueryParam(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

/**
 * A `where` (advanced filter tree) search value as the JSON text it stands for: a string stays, an object the router
 * parsed out of a hand-typed raw JSON value is written back, anything else (`[]`, `1`, `null`, `true`) is no tree.
 */
export function normalizeWhereParam(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? JSON.stringify(value) : undefined;
}

/**
 * Tolerant search schemas: whatever the address bar holds parses (to `undefined` when it means nothing), so a
 * hand-typed `?q=[]` or `?where=1` never reaches the route's error boundary. Use `queryParam` for a `q` that has
 * no route default (see the target and project detail routes), and `whereParam` for `where` everywhere.
 */
export const queryParam = z.unknown().transform(normalizeQueryParam);
export const whereParam = z.unknown().transform(normalizeWhereParam);

const BASE: TableSearchDefaults = {
  page: 1,
  pageSize: 10,
  sortBy: 'createdAt',
  sortOrder: 'DESC',
  filter: '',
  q: '',
};

/**
 * The search params a server-side table (`useServerDataTable`) reads, for a
 * route's `validateSearch`, and the defaults to hand `stripSearchParams` so they
 * stay out of the URL while unchanged:
 *
 *   search: { middlewares: [stripSearchParams(table.defaults)] }
 *
 * (Called in the route, not here, so it is typed against the route's search.)
 * The defaults still apply when reading, so a table sorts and pages exactly as
 * before; only a value someone changed shows up in the address bar (`?page=2`,
 * not `?page=1&pageSize=10&…&filter=`).
 *
 * @param overrides - Defaults that differ from page 1 / 10 rows / newest first.
 * @param extra - Other defaulted params of the route (e.g. `tab`) to strip too.
 */
export function tableSearch<E extends Record<string, unknown> = Record<never, never>>(
  overrides: Partial<TableSearchDefaults> = {},
  extra?: E,
) {
  const defaults = { ...BASE, ...overrides };
  return {
    shape: {
      page: z.number().default(defaults.page),
      pageSize: z.number().default(defaults.pageSize),
      sortBy: z.string().default(defaults.sortBy),
      sortOrder: z.enum(['ASC', 'DESC']).default(defaults.sortOrder),
      filter: z.string().default(defaults.filter),
      // Tolerant like `queryParam`; an absent or meaningless `q` is the page default.
      q: queryParam.transform((q) => q ?? defaults.q),
    },
    defaults: { ...defaults, ...(extra as E) },
  };
}
