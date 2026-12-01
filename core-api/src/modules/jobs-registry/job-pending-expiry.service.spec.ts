import {
  JOB_PENDING_EXPIRY_BATCH,
  JOB_PENDING_EXPIRY_MINUTES,
  JOB_PENDING_EXPIRY_REASON,
} from '@/common/constants/app.constants';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { JobErrorLog } from './entities/job-error-log.entity';
import { JobPendingExpiryService } from './job-pending-expiry.service';
import { WorkflowRunnerService } from './workflow-runner.service';

type ExpiredRow = { id: string; jobHistoryId: string | null };

/**
 * What TypeORM's Postgres driver returns for an UPDATE: `[rows, rowCount]`,
 * with `count` expired rows spread over `runs` runs.
 */
function expiredRows(count: number, runs = 1): [ExpiredRow[], number] {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `job-${i}`,
    jobHistoryId: `run-${i % runs}`,
  }));
  return [rows, rows.length];
}

describe('JobPendingExpiryService', () => {
  let service: JobPendingExpiryService;

  const manager = { query: jest.fn(), insert: jest.fn() };
  const dataSource = {
    transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) =>
      work(manager),
    ),
  };
  const workflowRunner = { advanceRun: jest.fn() };
  const redisLock = { withLock: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    manager.query.mockResolvedValue([[], 0]);
    redisLock.withLock.mockImplementation(
      (_key: string, _ttl: number, action: () => Promise<unknown>) => action(),
    );
    jest
      .spyOn(RedisLockService, 'current', 'get')
      .mockReturnValue(redisLock as unknown as RedisLockService);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JobPendingExpiryService,
        { provide: DataSource, useValue: dataSource },
        { provide: WorkflowRunnerService, useValue: workflowRunner },
      ],
    }).compile();

    service = module.get(JobPendingExpiryService);
  });

  it('cancels the pending jobs of an idle run and records why', async () => {
    manager.query.mockResolvedValueOnce(expiredRows(2));

    await service.expirePendingJobs();

    const [sql] = manager.query.mock.calls[0] as [string];
    expect(sql).toContain(`SET status = 'cancelled'`);
    expect(sql).toContain('"completedAt" = now()');
    expect(manager.insert).toHaveBeenCalledWith(JobErrorLog, [
      { jobId: 'job-0', logMessage: JOB_PENDING_EXPIRY_REASON, payload: '{}' },
      { jobId: 'job-1', logMessage: JOB_PENDING_EXPIRY_REASON, payload: '{}' },
    ]);
  });

  // A pending job of a healthy run can wait for hours behind its siblings:
  // only a run with nothing running and nothing finished lately is dead.
  it('only expires old pending jobs of a run with no recent activity', async () => {
    await service.expirePendingJobs();

    const [sql, params] = manager.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain(`j.status = 'pending'`);
    expect(sql).toContain('j."createdAt" < now() - make_interval(mins => $1)');
    // A job outside any run still needs to have been idle itself.
    expect(sql).toContain('(a."jobHistoryId" = j."jobHistoryId" OR a.id = j.id)');
    expect(sql).toContain(`a.status = 'in_progress'`);
    expect(sql).toContain(
      'COALESCE(a."completedAt", a."updatedAt") > now() - make_interval(mins => $1)',
    );
    expect(sql).toContain('FOR UPDATE OF j SKIP LOCKED');
    expect(params).toEqual([JOB_PENDING_EXPIRY_MINUTES, JOB_PENDING_EXPIRY_BATCH]);
  });

  it('advances each run it expired jobs of, once', async () => {
    manager.query.mockResolvedValueOnce(expiredRows(4, 2));

    await service.expirePendingJobs();

    expect(workflowRunner.advanceRun).toHaveBeenCalledTimes(2);
    expect(workflowRunner.advanceRun).toHaveBeenCalledWith('run-0');
    expect(workflowRunner.advanceRun).toHaveBeenCalledWith('run-1');
  });

  it('keeps sweeping while a batch comes back full', async () => {
    manager.query
      .mockResolvedValueOnce(expiredRows(JOB_PENDING_EXPIRY_BATCH))
      .mockResolvedValueOnce(expiredRows(3));

    await service.expirePendingJobs();

    expect(manager.query).toHaveBeenCalledTimes(2);
    expect(manager.insert).toHaveBeenCalledTimes(2);
  });

  it('writes nothing and advances nothing when no job expired', async () => {
    await service.expirePendingJobs();

    expect(manager.insert).not.toHaveBeenCalled();
    expect(workflowRunner.advanceRun).not.toHaveBeenCalled();
  });

  it('skips the advance for a job that belongs to no run', async () => {
    manager.query.mockResolvedValueOnce([[{ id: 'job-0', jobHistoryId: null }], 1]);

    await service.expirePendingJobs();

    expect(manager.insert).toHaveBeenCalled();
    expect(workflowRunner.advanceRun).not.toHaveBeenCalled();
  });

  it('keeps advancing the other runs when one fails', async () => {
    manager.query.mockResolvedValueOnce(expiredRows(2, 2));
    workflowRunner.advanceRun.mockRejectedValueOnce(new Error('deadlock'));

    await expect(service.expirePendingJobs()).resolves.toBeUndefined();

    expect(workflowRunner.advanceRun).toHaveBeenCalledTimes(2);
    expect(workflowRunner.advanceRun).toHaveBeenLastCalledWith('run-1');
  });

  it('does nothing while another replica holds the lock', async () => {
    redisLock.withLock.mockResolvedValue(null);

    await service.expirePendingJobs();

    expect(dataSource.transaction).not.toHaveBeenCalled();
  });
});
