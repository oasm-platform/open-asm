import type { ValueTransformer } from 'typeorm';

/** Postgres returns bigint as a string; graph versions stay far below 2^53 */
export const counterTransformer: ValueTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value === null || value === undefined ? value : Number(value)),
};
