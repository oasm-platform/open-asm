import {
  JOB_RETENTION_DAYS,
  JOB_RETENTION_DELETE_BATCH,
} from '@/common/constants/app.constants';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import { Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { JobRetentionService } from './job-retention.service';

/** What TypeORM's Postgres driver returns for a DELETE: `[rows, rowCount]`. */
function deleted(count: number): [{ id: string }[], number] {
  const rows = Array.from({ length: count }, (_, i) => ({ id: `job-${i}` }));
  return [rows, rows.length];
}

describe('JobRetentionService', () => {
  let service: JobRetentionService;

  const dataSource = { query: jest.fn() };
  const redisLock = { withLock: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    dataSource.query.mockResolvedValue(deleted(0));
    redisLock.withLock.mockImplementation(
      (_key: string, _ttl: number, action: () => Promise<unknown>) => action(),
    );
    jest
      .spyOn(RedisLockService, 'current', 'get')
      .mockReturnValue(redisLock as unknown as RedisLockService);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JobRetentionService,
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get(JobRetentionService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('only deletes old jobs in a terminal status, one batch per statement', async () => {
    await service.pruneExpiredJobs();

    const [sql, params] = dataSource.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('DELETE FROM jobs');
    expect(params).toEqual([
      JOB_RETENTION_DAYS,
      ['completed', 'failed', 'cancelled', 'skipped'],
      JOB_RETENTION_DELETE_BATCH,
    ]);
  });

  // Without its job row a cancelled port scan would look complete to the host history.
  it('keeps a cancelled port scan job whose ports are stored', async () => {
    await service.pruneExpiredJobs();

    const [sql] = dataSource.query.mock.calls[0] as [string, unknown[]];
    const doomed = sql.slice(0, sql.indexOf('DELETE FROM jobs')).replace(/\s+/g, ' ');
    expect(doomed).toContain(
      `AND NOT ( status = 'cancelled' AND category = 'ports_scanner' AND EXISTS (` +
        `SELECT 1 FROM ports p WHERE p."jobHistoryId" = jobs."jobHistoryId" ` +
        `AND p."assetId" = jobs."assetId"::text) ) LIMIT $3`,
    );
  });

  // The driver answers a DELETE with `[rows, rowCount]`: read as the rows,
  // its length was always 2, so the sweep stopped after one batch a day.
  it('keeps deleting while a batch comes back full', async () => {
    dataSource.query
      .mockResolvedValueOnce(deleted(JOB_RETENTION_DELETE_BATCH))
      .mockResolvedValueOnce(deleted(JOB_RETENTION_DELETE_BATCH))
      .mockResolvedValueOnce(deleted(3));

    await service.pruneExpiredJobs();

    expect(dataSource.query).toHaveBeenCalledTimes(3);
  });

  it('logs how many jobs it actually deleted', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    dataSource.query
      .mockResolvedValueOnce(deleted(JOB_RETENTION_DELETE_BATCH))
      .mockResolvedValueOnce(deleted(3));

    await service.pruneExpiredJobs();

    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`pruned ${JOB_RETENTION_DELETE_BATCH + 3} job(s)`),
    );
  });

  it('logs nothing when nothing was old enough', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    await service.pruneExpiredJobs();

    expect(dataSource.query).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('pruned'));
  });

  it('does nothing while another replica holds the lock', async () => {
    redisLock.withLock.mockResolvedValue(null);

    await service.pruneExpiredJobs();

    expect(dataSource.query).not.toHaveBeenCalled();
  });
});
