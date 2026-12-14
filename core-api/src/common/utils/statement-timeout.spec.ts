import { InvalidInputError } from '@/common/errors/domain.errors';
import { Logger } from '@nestjs/common';
import { QueryFailedError, type DataSource } from 'typeorm';
import {
  DEFAULT_LIST_QUERY_TIMEOUT_MS,
  listQueryTimeoutMs,
  withStatementTimeout,
} from './statement-timeout';

const fakeRunner = () => {
  const calls: string[] = [];
  const runner = {
    isTransactionActive: false,
    startTransaction: jest.fn(() => {
      calls.push('begin');
      runner.isTransactionActive = true;
      return Promise.resolve();
    }),
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push(`query ${sql} ${JSON.stringify(params)}`);
      return Promise.resolve();
    }),
    commitTransaction: jest.fn(() => {
      calls.push('commit');
      runner.isTransactionActive = false;
      return Promise.resolve();
    }),
    rollbackTransaction: jest.fn(() => {
      calls.push('rollback');
      runner.isTransactionActive = false;
      return Promise.resolve();
    }),
    release: jest.fn(() => {
      calls.push('release');
      return Promise.resolve();
    }),
  };
  const dataSource = { createQueryRunner: () => runner } as unknown as DataSource;
  return { runner, calls, dataSource };
};

const canceled = () =>
  new QueryFailedError('SELECT 1', [], Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));

describe('listQueryTimeoutMs', () => {
  it('defaults to 10 seconds (the timeout is per statement; one list runs up to 3)', () => {
    expect(DEFAULT_LIST_QUERY_TIMEOUT_MS).toBe(10_000);
    expect(listQueryTimeoutMs({})).toBe(10_000);
  });

  it('reads LIST_QUERY_TIMEOUT_MS and ignores anything that is not a positive whole number', () => {
    expect(listQueryTimeoutMs({ LIST_QUERY_TIMEOUT_MS: '250' })).toBe(250);
    for (const bad of ['', '0', '-5', '1.5', 'abc']) {
      expect(listQueryTimeoutMs({ LIST_QUERY_TIMEOUT_MS: bad })).toBe(10_000);
    }
  });
});

describe('withStatementTimeout', () => {
  it('sets a transaction-local timeout (as a bound parameter), runs the work on that runner, commits and releases', async () => {
    const { runner, calls, dataSource } = fakeRunner();
    const result = await withStatementTimeout(dataSource, (r) => {
      expect(r).toBe(runner);
      calls.push('work');
      return Promise.resolve(42);
    }, 1234);
    expect(result).toBe(42);
    expect(calls).toEqual([
      'begin',
      `query SELECT set_config('statement_timeout', $1, true) ["1234"]`,
      'work',
      'commit',
      'release',
    ]);
  });

  it('rolls back, releases and rethrows an ordinary error unchanged', async () => {
    const { calls, dataSource } = fakeRunner();
    const boom = new Error('boom');
    await expect(withStatementTimeout(dataSource, () => Promise.reject(boom), 100)).rejects.toBe(boom);
    expect(calls).toEqual([
      'begin',
      `query SELECT set_config('statement_timeout', $1, true) ["100"]`,
      'rollback',
      'release',
    ]);
  });

  it('turns a cancelled query (57014) into a 400-class domain error that asks to narrow the filter', async () => {
    const { calls, dataSource } = fakeRunner();
    const error = await withStatementTimeout(dataSource, () => Promise.reject(canceled()), 100).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidInputError);
    expect((error as Error).message).toBe('The filter is too expensive to run; narrow it and try again');
    expect(calls.slice(-2)).toEqual(['rollback', 'release']);
  });

  it('keeps other database errors as they are', async () => {
    const { dataSource } = fakeRunner();
    const other = new QueryFailedError('SELECT 1', [], Object.assign(new Error('x'), { code: '22P02' }));
    await expect(withStatementTimeout(dataSource, () => Promise.reject(other), 100)).rejects.toBe(other);
  });

  it('releases the runner even when the rollback itself fails', async () => {
    const { runner, dataSource } = fakeRunner();
    runner.rollbackTransaction.mockRejectedValueOnce(new Error('connection lost'));
    const boom = new Error('boom');
    await expect(withStatementTimeout(dataSource, () => Promise.reject(boom), 100)).rejects.toBe(boom);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('releases the runner when the transaction cannot even start', async () => {
    const { runner, dataSource } = fakeRunner();
    const down = new Error('db down');
    runner.startTransaction.mockRejectedValueOnce(down);
    await expect(withStatementTimeout(dataSource, () => Promise.resolve(1), 100)).rejects.toBe(down);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });
});


describe('withStatementTimeout release failures', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs the release failure instead of throwing it', async () => {
    const { runner, dataSource } = fakeRunner();
    runner.release.mockRejectedValueOnce(new Error('release blew up'));
    await withStatementTimeout(dataSource, () => Promise.resolve(1), 100);
    expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('release blew up'));
  });

  it('keeps the original error when release() fails too', async () => {
    const { runner, dataSource } = fakeRunner();
    runner.release.mockRejectedValueOnce(new Error('release blew up'));
    const boom = new Error('boom');
    await expect(withStatementTimeout(dataSource, () => Promise.reject(boom), 100)).rejects.toBe(boom);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('keeps the 400-class error of a cancelled query when release() fails too', async () => {
    const { runner, dataSource } = fakeRunner();
    runner.release.mockRejectedValueOnce(new Error('release blew up'));
    const error = await withStatementTimeout(dataSource, () => Promise.reject(canceled()), 100).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidInputError);
  });

  it('still returns the result when only release() fails', async () => {
    const { runner, dataSource } = fakeRunner();
    runner.release.mockRejectedValueOnce(new Error('release blew up'));
    await expect(withStatementTimeout(dataSource, () => Promise.resolve(7), 100)).resolves.toBe(7);
  });
});
