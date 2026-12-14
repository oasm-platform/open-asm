import { InvalidInputError } from '@/common/errors/domain.errors';
import { Logger } from '@nestjs/common';
import { QueryFailedError, type DataSource, type QueryRunner } from 'typeorm';

const logger = new Logger('withStatementTimeout');

/**
 * 10 s PER STATEMENT. A list is up to 3 statements in one transaction
 * (TypeORM `getManyAndCount` with a join and `take`: the id page, the rows,
 * the count; the tabs add facet or "is new" queries), so the worst case for one
 * request is about 3x this (30 s) while holding one pooled connection
 * (`DB_POOL_SIZE`, 30). Lower `LIST_QUERY_TIMEOUT_MS` rather than raise it.
 */
export const DEFAULT_LIST_QUERY_TIMEOUT_MS = 10_000;
/** Postgres SQLSTATE query_canceled: raised when statement_timeout fires. */
const QUERY_CANCELED = '57014';

/** The per-statement list-query budget: LIST_QUERY_TIMEOUT_MS when it is a positive whole number, else 10 s. */
export function listQueryTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.LIST_QUERY_TIMEOUT_MS;
  const ms = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : 0;
  return ms > 0 ? ms : DEFAULT_LIST_QUERY_TIMEOUT_MS;
}

const isQueryCanceled = (error: unknown): boolean =>
  error instanceof QueryFailedError &&
  (error.driverError as { code?: unknown } | undefined)?.code === QUERY_CANCELED;

/**
 * Runs read-only list queries under `statement_timeout`, so a filter that
 * makes Postgres scan for minutes is cancelled instead of holding a pooled
 * connection. `run` gets a query runner inside a transaction with the timeout
 * set LOCAL to it (it reverts with the transaction, the pooled connection is
 * never left with it); attach it to each builder with `setQueryRunner`. A
 * cancelled query becomes an InvalidInputError (400) asking to narrow the
 * filter. The runner is always released; a failing `release()` is logged and
 * never replaces the result or the error of the work itself.
 *
 * `statement_timeout` applies to EACH statement, not to the transaction: a
 * `run` of N statements can take up to N x `timeoutMs`.
 */
export async function withStatementTimeout<T>(
  dataSource: DataSource,
  run: (runner: QueryRunner) => Promise<T>,
  timeoutMs: number = listQueryTimeoutMs(),
): Promise<T> {
  const runner = dataSource.createQueryRunner();
  try {
    await runner.startTransaction();
    // SET LOCAL takes no bind parameters; set_config(..., true) is the same thing.
    await runner.query(`SELECT set_config('statement_timeout', $1, true)`, [String(timeoutMs)]);
    const result = await run(runner);
    await runner.commitTransaction();
    return result;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
    throw isQueryCanceled(error)
      ? new InvalidInputError('The filter is too expensive to run; narrow it and try again', { cause: error })
      : error;
  } finally {
    try {
      await runner.release();
    } catch (releaseError) {
      logger.warn(`Could not release the query runner: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
    }
  }
}
