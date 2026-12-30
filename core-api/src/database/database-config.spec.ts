import {
  DB_POOL_SIZE,
  JOB_RESULT_CONCURRENCY,
  MAX_CONCURRENT_RUN_ADVANCES,
} from '@/common/constants/app.constants';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaults, types } from 'pg';
import { dataSourceOptions } from './database-config';
import { parseUtcTimestamp } from './pg-utc-timestamps';

/** A build without `ee/` has no credit worker, so the path may not exist. */
const creditsConcurrency = (): number => {
  const path = join(__dirname, '../ee/workspace-credits/workspace-credits.constants.ts');
  return existsSync(path)
    ? jest.requireActual<{ WORKSPACE_CREDITS_CONCURRENCY: number }>(path)
        .WORKSPACE_CREDITS_CONCURRENCY
    : 0;
};

describe('dataSourceOptions', () => {
  it('reads and writes timestamp columns as UTC for every connection', () => {
    // Set on import, before the app, the TypeORM CLI or better-auth connect
    expect(types.getTypeParser(types.builtins.TIMESTAMP, 'text')).toBe(
      parseUtcTimestamp,
    );
    expect(defaults.parseInputDatesAsUTC).toBe(true);
  });

  it('sizes the connection pool explicitly instead of the driver default of 10', () => {
    expect(dataSourceOptions.poolSize).toBe(DB_POOL_SIZE);
  });

  it('leaves connections for claims and requests when results and advances peak', () => {
    // Every result processor and every admitted advance can hold a connection
    // at once; an advance borrows one more while it holds the run's lock, and a
    // job posting workspace credits holds one for its transaction.
    const peak =
      JOB_RESULT_CONCURRENCY +
      2 * MAX_CONCURRENT_RUN_ADVANCES +
      creditsConcurrency();
    expect(peak).toBeLessThan(DB_POOL_SIZE);
  });
});
