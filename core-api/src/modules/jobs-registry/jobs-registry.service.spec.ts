import { JOB_MAX_RETRIES } from '@/common/constants/app.constants';
import { BullMQName, DataKind, JobStatus, TargetType, ToolCategory, WorkerType } from '@/common/enums/enum';
import { getQueueToken } from '@nestjs/bullmq';

import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In, Not } from 'typeorm';
import { ProjectWorkflow } from '../projects/entities/project-workflow.entity';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import { DataAdapterService } from '../data-adapter/data-adapter.service';
import { StorageService } from '../storage/storage.service';
import { ToolConfigProfilesService } from '../tools/tool-config-profiles.service';
import type { Tool } from '../tools/entities/tools.entity';
import { ToolsService } from '../tools/tools.service';
import { WorkerStreamRegistry } from '../workers/worker-stream-registry.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { JobErrorLog } from './entities/job-error-log.entity';
import { JobHistory } from './entities/job-history.entity';
import type { UpdateResultDto } from './dto/jobs-registry.dto';
import { Job } from './entities/job.entity';
import {
  JOB_STILL_ACTIVE_MESSAGE,
  JobsRegistryService,
  RUN_ALREADY_FINISHED_MESSAGE,
} from './jobs-registry.service';
import { ConflictError, ForbiddenError, NotFoundError } from '@/common/errors/domain.errors';

const HOST = [TargetType.DOMAIN, TargetType.IP, TargetType.CIDR];

describe('JobsRegistryService', () => {
  let service: JobsRegistryService;

  const mockJobRepository = {
    createQueryBuilder: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    addGroupBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getRawMany: jest.fn(),
    getManyAndCount: jest.fn(),
    getOne: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    count: jest.fn(),
    exists: jest.fn(),
  };

  const mockJobHistoryRepository = {
    createQueryBuilder: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
  };

  const mockJobErrorLogRepository = {
    createQueryBuilder: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
  };

  const mockProjectWorkflowRepository = {
    createQueryBuilder: jest.fn(),
  };

  let mockProjectWorkflowQB: {
    select: jest.Mock;
    innerJoin: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    getOne: jest.Mock;
  };

  const mockDataSource = {
    createQueryRunner: jest.fn(),
    getRepository: jest.fn(),
    transaction: jest.fn(),
  };

  const mockDataAdapterService = {
    syncData: jest.fn(),
  };

  const mockStorageService = {
    upload: jest.fn(),
  };

  const mockToolsService = {
    getInstalledTools: jest.fn(),
    getToolByNames: jest.fn(),
    hasConnectorWorker: jest.fn().mockResolvedValue(true),
  };

  const mockWorkspacesService = {
    getWorkspaceConfigValue: jest.fn(),
    assertNotBanned: jest.fn().mockResolvedValue(undefined),
  };

  const mockConnectorRegistryService = {
    getConnector: jest.fn(),
    requiresConfig: jest.fn().mockReturnValue(false),
    getAllConnectors: jest.fn().mockReturnValue([]),
  };

    const mockToolConfigProfilesService = {
    assertProfileOwnership: jest.fn(),
    resolveConfigForDispatch: jest.fn(),
    resolveConfigForJob: jest.fn(),
    sealJobConfig: jest.fn(
      (_workspaceId: string, _tool: string, config: unknown) =>
        Promise.resolve(config ?? null),
    ),
  };

  const mockWorkerStreamRegistry = {
    publishCancel: jest.fn().mockResolvedValue(undefined),
    publishJobsAvailable: jest.fn().mockResolvedValue(undefined),
    register: jest.fn(),
    unregister: jest.fn(),
  };

  beforeEach(async () => {
    mockProjectWorkflowQB = {
      select: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    };
    mockProjectWorkflowRepository.createQueryBuilder.mockReturnValue(
      mockProjectWorkflowQB,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: getRepositoryToken(Job),
          useValue: mockJobRepository,
        },
        {
          provide: getRepositoryToken(JobHistory),
          useValue: mockJobHistoryRepository,
        },
        {
          provide: getRepositoryToken(JobErrorLog),
          useValue: mockJobErrorLogRepository,
        },
        {
          provide: getRepositoryToken(ProjectWorkflow),
          useValue: mockProjectWorkflowRepository,
        },
        {
          provide: DataSource,
          useValue: mockDataSource,
        },
        {
          provide: DataAdapterService,
          useValue: mockDataAdapterService,
        },
        {
          provide: StorageService,
          useValue: mockStorageService,
        },
        {
          provide: ToolsService,
          useValue: mockToolsService,
        },
        {
          provide: WorkspacesService,
          useValue: mockWorkspacesService,
        },
        {
          provide: getQueueToken(BullMQName.JOB_RESULT),
          useValue: { add: jest.fn() },
        },
        {
          provide: EventEmitter2,
          useValue: { emit: jest.fn() },
        },
        {
          provide: ConnectorRegistryService,
          useValue: mockConnectorRegistryService,
        },
        {
          provide: ToolConfigProfilesService,
          useValue: mockToolConfigProfilesService,
        },
        {
          provide: WorkerStreamRegistry,
          useValue: mockWorkerStreamRegistry,
        },
        JobsRegistryService,
      ],
    }).compile();

    service = module.get<JobsRegistryService>(JobsRegistryService);
    // Manually set optional toolsService since @Optional() dependencies may not be injected in tests
    (service as any).toolsService = mockToolsService;
    // The mocks are module-scoped, so cancel pushes must not leak between tests.
    mockWorkerStreamRegistry.publishCancel.mockClear();
  });

  describe('reRunJob', () => {
    const mockWorkspaceId = 'workspace-uuid';
    const mockJobId = 'job-uuid';
    const mockJob = {
      id: mockJobId,
      status: JobStatus.COMPLETED,
      workerId: 'worker-uuid',
      retryCount: 0,
      asset: {
        target: {
          id: 'target-uuid',
        },
      },
    };

    it('should successfully re-run a job', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          update: jest.fn().mockResolvedValue({ affected: 1 }),
        },
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(mockJob);

      const result = await service.reRunJob(mockWorkspaceId, mockJobId);

      expect(mockJobRepository.createQueryBuilder).toHaveBeenCalledWith('job');
      expect(mockQueryRunner.connect).toHaveBeenCalled();
      expect(mockQueryRunner.startTransaction).toHaveBeenCalled();
      expect(mockQueryRunner.commitTransaction).toHaveBeenCalled();
      expect(result).toEqual({ message: 'Job re-run successfully' });
      // Workers in the workspace are nudged to claim it now, not on next poll.
      expect(mockWorkerStreamRegistry.publishJobsAvailable).toHaveBeenCalledWith(
        mockWorkspaceId,
      );

      // The run counter is raised in SQL, not from the unlocked read: two
      // re-runs must never hand out the same run (#1015).
      expect(mockQueryRunner.manager.update).toHaveBeenCalledWith(
        Job,
        { id: mockJobId, status: Not(In([JobStatus.PENDING, JobStatus.IN_PROGRESS])) },
        { status: JobStatus.PENDING, retryCount: expect.any(Function) },
      );
      const [, , values] = mockQueryRunner.manager.update.mock.calls[0] as [
        unknown,
        unknown,
        { retryCount: () => string },
      ];
      expect(values.retryCount()).toBe('"retryCount" + 1');
    });

    it('refuses a queued or running job with a conflict (a second run would take its result)', async () => {
      // The update matches nothing: the job is PENDING or IN_PROGRESS.
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: { update: jest.fn().mockResolvedValue({ affected: 0 }) },
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue({
        ...mockJob,
        status: JobStatus.IN_PROGRESS,
      });
      mockWorkerStreamRegistry.publishJobsAvailable.mockClear();

      await expect(
        service.reRunJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow(new ConflictError(JOB_STILL_ACTIVE_MESSAGE));

      expect(mockQueryRunner.commitTransaction).not.toHaveBeenCalled();
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
      expect(mockQueryRunner.release).toHaveBeenCalled();
      expect(mockWorkerStreamRegistry.publishJobsAvailable).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when job not found in workspace', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          createQueryBuilder: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null),
        },
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(null);

      await expect(
        service.reRunJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow(NotFoundError);
      await expect(
        service.reRunJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow('Job not found in workspace');

      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it('should rollback transaction when error occurs', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          save: jest.fn(),
        },
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockRejectedValue(new Error('Database error'));

      await expect(
        service.reRunJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow('Database error');
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });
  });

  describe('cancelJob', () => {
    const mockWorkspaceId = 'workspace-uuid';
    const mockJobId = 'job-uuid';
    const runningJob = {
      id: mockJobId,
      status: JobStatus.IN_PROGRESS,
      workerId: 'worker-uuid',
      retryCount: 3,
      asset: { target: { id: 'target-uuid' } },
    };

    // `found` is the row read under the lock, which can differ from the
    // tenant check's read when a claim committed in between.
    const queryRunnerFor = (found: unknown) => ({
      connect: jest.fn(),
      startTransaction: jest.fn(),
      manager: {
        findOne: jest.fn().mockResolvedValue(found),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      },
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
    });

    it('should successfully cancel a job', async () => {
      const mockQueryRunner = queryRunnerFor(runningJob);
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(runningJob);

      const result = await service.cancelJob(mockWorkspaceId, mockJobId);

      expect(mockJobRepository.createQueryBuilder).toHaveBeenCalledWith('job');
      expect(mockQueryRunner.connect).toHaveBeenCalled();
      expect(mockQueryRunner.startTransaction).toHaveBeenCalled();
      expect(mockQueryRunner.commitTransaction).toHaveBeenCalled();
      expect(result).toEqual({ message: 'Job cancelled successfully' });
      expect(mockQueryRunner.manager.update).toHaveBeenCalledWith(
        Job,
        { id: mockJobId },
        { status: JobStatus.CANCELLED },
      );
    });

    it('reads the job under its row lock, inside the transaction', async () => {
      // A claim committing right now holds the row: the lock makes the cancel
      // wait for it instead of deciding on the job as it was before.
      const mockQueryRunner = queryRunnerFor(runningJob);
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(runningJob);

      await service.cancelJob(mockWorkspaceId, mockJobId);

      expect(mockQueryRunner.manager.findOne).toHaveBeenCalledWith(Job, {
        where: { id: mockJobId },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('publishes a cancel to the worker stream when the job was running', async () => {
      // Given: a job that a worker is executing right now
      const mockQueryRunner = queryRunnerFor(runningJob);
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(runningJob);

      // When: the job is cancelled from the console
      await service.cancelJob(mockWorkspaceId, mockJobId);

      // Then: the owning worker is told to stop, after the DB commit
      expect(mockWorkerStreamRegistry.publishCancel).toHaveBeenCalledWith({
        workerId: 'worker-uuid',
        jobId: mockJobId,
        reason: 'cancelled by user',
        // The run read under the lock: a re-run of the job is left alone.
        runGeneration: 3,
      });
      expect(
        mockQueryRunner.commitTransaction.mock.invocationCallOrder[0],
      ).toBeLessThan(
        mockWorkerStreamRegistry.publishCancel.mock.invocationCallOrder[0],
      );
    });

    it('stops the worker whose claim committed while the cancel waited (#994)', async () => {
      // Given: the tenant check saw the job pending, the locked read sees the
      // claim that committed meanwhile
      const pendingJob = { ...runningJob, status: JobStatus.PENDING, workerId: undefined };
      mockDataSource.createQueryRunner.mockReturnValue(queryRunnerFor(runningJob));
      mockJobRepository.getOne.mockResolvedValue(pendingJob);

      await service.cancelJob(mockWorkspaceId, mockJobId);

      expect(mockWorkerStreamRegistry.publishCancel).toHaveBeenCalledWith({
        workerId: 'worker-uuid',
        jobId: mockJobId,
        reason: 'cancelled by user',
        // The run read under the lock: a re-run of the job is left alone.
        runGeneration: 3,
      });
    });

    it('does not publish a cancel when no worker was running the job', async () => {
      // Given: a queued job that no worker has picked up
      const pendingJob = {
        id: mockJobId,
        status: JobStatus.PENDING,
        retryCount: 0,
        asset: { target: { id: 'target-uuid' } },
      };
      mockDataSource.createQueryRunner.mockReturnValue(queryRunnerFor(pendingJob));
      mockJobRepository.getOne.mockResolvedValue(pendingJob);

      // When
      await service.cancelJob(mockWorkspaceId, mockJobId);

      // Then: nobody is told to stop anything
      expect(mockWorkerStreamRegistry.publishCancel).not.toHaveBeenCalled();
    });

    it.each([
      [JobStatus.COMPLETED, 3],
      [JobStatus.FAILED, JOB_MAX_RETRIES],
      [JobStatus.SKIPPED, 3],
      [JobStatus.CANCELLED, 3],
    ])('keeps the outcome of a %s job (retryCount %i) and stops nobody (#1013)', async (status, retryCount) => {
      const finished = { ...runningJob, status, retryCount };
      const mockQueryRunner = queryRunnerFor(finished);
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(finished);

      const result = await service.cancelJob(mockWorkspaceId, mockJobId);

      expect(result).toEqual({ message: 'Job already finished' });
      expect(mockQueryRunner.manager.update).not.toHaveBeenCalled();
      expect(mockWorkerStreamRegistry.publishCancel).not.toHaveBeenCalled();
      expect(
        mockQueryRunner.commitTransaction.mock.calls.length +
          mockQueryRunner.rollbackTransaction.mock.calls.length,
      ).toBe(1);
      expect(mockQueryRunner.release).toHaveBeenCalled();
    });

    it('cancels a FAILED job the stale-worker sweep would retry', async () => {
      // Retries left: left FAILED, the sweep would requeue it within a minute.
      const retryable = {
        ...runningJob,
        status: JobStatus.FAILED,
        retryCount: JOB_MAX_RETRIES - 1,
      };
      const mockQueryRunner = queryRunnerFor(retryable);
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(retryable);

      const result = await service.cancelJob(mockWorkspaceId, mockJobId);

      expect(result).toEqual({ message: 'Job cancelled successfully' });
      expect(mockQueryRunner.manager.update).toHaveBeenCalledWith(
        Job,
        { id: mockJobId },
        { status: JobStatus.CANCELLED },
      );
      expect(mockQueryRunner.commitTransaction).toHaveBeenCalled();
      // Nothing is executing it, so no worker is told to stop.
      expect(mockWorkerStreamRegistry.publishCancel).not.toHaveBeenCalled();
    });

    it('fails and rolls back when the job is gone by the locked read', async () => {
      const mockQueryRunner = queryRunnerFor(null);
      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(runningJob);

      await expect(service.cancelJob(mockWorkspaceId, mockJobId)).rejects.toThrow(
        NotFoundError,
      );
      expect(mockQueryRunner.manager.update).not.toHaveBeenCalled();
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(mockWorkerStreamRegistry.publishCancel).not.toHaveBeenCalled();
    });

    it('still reports success when publishing the cancel fails', async () => {
      // Given: a running job whose stream cannot be reached
      mockDataSource.createQueryRunner.mockReturnValue(queryRunnerFor(runningJob));
      mockJobRepository.getOne.mockResolvedValue(runningJob);
      mockWorkerStreamRegistry.publishCancel.mockRejectedValueOnce(
        new Error('redis down'),
      );

      // When / Then: the cancellation itself still succeeds (best-effort push)
      await expect(
        service.cancelJob(mockWorkspaceId, mockJobId),
      ).resolves.toEqual({ message: 'Job cancelled successfully' });
    });
    it('should throw NotFoundException when job not found in workspace', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          createQueryBuilder: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null),
        },
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(null);

      await expect(
        service.cancelJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow(NotFoundError);
      await expect(
        service.cancelJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow('Job not found in workspace');

      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it('should rollback transaction when error occurs', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          createQueryBuilder: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockRejectedValue(new Error('Database error')),
        },
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockRejectedValue(new Error('Database error'));

      await expect(
        service.cancelJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow('Database error');
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });
  });

  describe('cancelJobHistory', () => {
    const mockWorkspaceId = 'workspace-uuid';
    const mockHistoryId = 'history-uuid';

    const buildQueryRunner = ({
      belongsToWorkspace = true,
      affected = 3,
      running = [] as { jobId: string; workerId: string; retryCount?: number }[],
      steps = {},
      jobsInRun = affected,
      isCompleted = false,
    } = {}) => {
      const ownershipBuilder = {
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getExists: jest.fn().mockResolvedValue(belongsToWorkspace),
      };
      const runningBuilder = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue(running),
      };
      const updateBuilder = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected }),
      };
      const historyBuilder = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({
          id: mockHistoryId,
          steps,
          isCompleted,
        }),
      };
      const update = jest.fn().mockResolvedValue({ affected: 1 });
      const query = jest.fn().mockResolvedValue([{ count: String(jobsInRun) }]);
      const manager = {
        // Four shapes: the 'jobHistory' alias is the ownership lookup,
        // 'job_history' the locked run read, 'job' the "which jobs are
        // executing right now" lookup, and no alias is the bulk update.
        createQueryBuilder: jest.fn((entity?: unknown, alias?: string) => {
          if (alias === 'job') return runningBuilder;
          if (alias === 'job_history') return historyBuilder;
          return entity ? ownershipBuilder : updateBuilder;
        }),
        update,
      };

      return {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager,
        query,
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
        ownershipBuilder,
        historyBuilder,
        runningBuilder,
        updateBuilder,
        update,
      };
    };

    it('cancels only the jobs that have not finished', async () => {
      const qr = buildQueryRunner();
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      await service.cancelJobHistory(mockWorkspaceId, mockHistoryId);

      // Queued, running, and failed ones the sweep would requeue
      // (`isRetriedFailedJob`). Completed, skipped, cancelled and exhausted
      // failed jobs keep their result.
      expect(qr.updateBuilder.andWhere).toHaveBeenCalledWith(
        '(status IN (:...active) OR (status = :failed AND "retryCount" < :maxRetries AND "assetId" IS NOT NULL))',
        {
          active: [JobStatus.PENDING, JobStatus.IN_PROGRESS],
          failed: JobStatus.FAILED,
          maxRetries: JOB_MAX_RETRIES,
        },
      );
    });

    it('sets the completion time of the jobs it cancels', async () => {
      const qr = buildQueryRunner({ affected: 100 });
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.cancelJobHistory(
        mockWorkspaceId,
        mockHistoryId,
      );

      // COALESCE keeps the completedAt of a failed job that was being retried.
      expect(qr.updateBuilder.set).toHaveBeenCalledWith({
        status: JobStatus.CANCELLED,
        completedAt: expect.any(Function),
      });
      expect(qr.updateBuilder.where).toHaveBeenCalledWith(
        '"jobHistoryId" = :jobHistoryId',
        { jobHistoryId: mockHistoryId },
      );
      expect(qr.commitTransaction).toHaveBeenCalled();
      expect(result.message).toContain('100');
      // Nothing was executing, so no worker is told to stop.
      expect(mockWorkerStreamRegistry.publishCancel).not.toHaveBeenCalled();
    });

    it('stops every job of the run that a worker was executing', async () => {
      const qr = buildQueryRunner({
        affected: 2,
        running: [
          { jobId: 'job-a', workerId: 'worker-1', retryCount: 0 },
          { jobId: 'job-b', workerId: 'worker-2', retryCount: 2 },
        ],
      });
      mockDataSource.createQueryRunner.mockReturnValue(qr);
      mockWorkerStreamRegistry.publishCancel.mockClear();

      await service.cancelJobHistory(mockWorkspaceId, mockHistoryId);

      // Each job's run is read with it, under the run's job locks.
      expect(qr.runningBuilder.addSelect).toHaveBeenCalledWith(
        'job.retryCount',
        'retryCount',
      );
      expect(mockWorkerStreamRegistry.publishCancel).toHaveBeenCalledTimes(2);
      expect(mockWorkerStreamRegistry.publishCancel).toHaveBeenCalledWith({
        workerId: 'worker-1',
        jobId: 'job-a',
        reason: 'run cancelled by user',
        runGeneration: 0,
      });
      expect(mockWorkerStreamRegistry.publishCancel).toHaveBeenCalledWith({
        workerId: 'worker-2',
        jobId: 'job-b',
        reason: 'run cancelled by user',
        runGeneration: 2,
      });
    });

    it('publishes the cancels concurrently, not one after another (#1016)', async () => {
      // With Redis down each publish hangs for seconds; awaited in turn, a
      // run with many running jobs kept the request open for minutes.
      const qr = buildQueryRunner({
        running: [
          { jobId: 'job-a', workerId: 'worker-1' },
          { jobId: 'job-b', workerId: 'worker-2' },
        ],
      });
      mockDataSource.createQueryRunner.mockReturnValue(qr);
      const pending: Array<(value?: unknown) => void> = [];
      mockWorkerStreamRegistry.publishCancel.mockImplementation(
        () => new Promise((resolve) => pending.push(resolve)),
      );

      try {
        const cancel = service.cancelJobHistory(mockWorkspaceId, mockHistoryId);
        for (let i = 0; i < 20 && pending.length < 2; i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }

        expect(mockWorkerStreamRegistry.publishCancel).toHaveBeenCalledTimes(2);
        pending.forEach((resolve) => resolve());
        await expect(cancel).resolves.toBeDefined();
      } finally {
        mockWorkerStreamRegistry.publishCancel.mockResolvedValue(undefined);
      }
    });

    it('logs each failed publish and still answers (#1016)', async () => {
      const qr = buildQueryRunner({
        running: [
          { jobId: 'job-a', workerId: 'worker-1' },
          { jobId: 'job-b', workerId: 'worker-2' },
        ],
      });
      mockDataSource.createQueryRunner.mockReturnValue(qr);
      mockWorkerStreamRegistry.publishCancel
        .mockRejectedValueOnce(new Error('redis down'))
        .mockRejectedValueOnce(new Error('redis down'));
      const warn = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => undefined);

      await expect(
        service.cancelJobHistory(mockWorkspaceId, mockHistoryId),
      ).resolves.toBeDefined();

      expect(warn).toHaveBeenCalledWith(
        'Failed to publish cancel for job job-a to worker worker-1: redis down',
      );
      expect(warn).toHaveBeenCalledWith(
        'Failed to publish cancel for job job-b to worker worker-2: redis down',
      );
      warn.mockRestore();
    });

    it('locks the run, then its jobs, before reading the running ones (#994)', async () => {
      // An advance inserting jobs holds the run row, a claim committing now
      // holds its job row: both are waited for, so the running read and the
      // bulk update see every job of the run. Run first, like `advance`.
      const qr = buildQueryRunner();
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      await service.cancelJobHistory(mockWorkspaceId, mockHistoryId);

      expect(qr.historyBuilder.setLock).toHaveBeenCalledWith(
        'for_no_key_update',
        undefined,
        ['job_history'],
      );
      const [sql, params] = qr.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toMatch(/FOR UPDATE/);
      expect(params).toEqual([mockHistoryId]);
      expect(qr.historyBuilder.getOne.mock.invocationCallOrder[0]).toBeLessThan(
        qr.query.mock.invocationCallOrder[0],
      );
      expect(qr.query.mock.invocationCallOrder[0]).toBeLessThan(
        qr.runningBuilder.getRawMany.mock.invocationCallOrder[0],
      );
      expect(qr.runningBuilder.getRawMany.mock.invocationCallOrder[0]).toBeLessThan(
        qr.updateBuilder.execute.mock.invocationCallOrder[0],
      );
    });

    it('closes the run so no further step can ever be dispatched', async () => {
      const qr = buildQueryRunner({
        steps: {
          'Port Scan': { status: 'pending', jobs: 0 },
          'HTTP Probe': { status: 'dispatched', jobs: 2 },
          'Vuln Scan': { status: 'done', jobs: 1 },
        },
      });
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      await service.cancelJobHistory(mockWorkspaceId, mockHistoryId);

      const [, , patch]: [unknown, unknown, Record<string, unknown>] = qr
        .update.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
      expect(qr.update).toHaveBeenCalledWith(
        JobHistory,
        { id: mockHistoryId },
        expect.objectContaining({ isCompleted: true }),
      );
      expect(patch.steps).toMatchObject({
        'Port Scan': { status: 'skipped', reason: 'run-cancelled' },
        'HTTP Probe': { status: 'skipped', reason: 'run-cancelled' },
        'Vuln Scan': { status: 'done' },
      });
    });

    describe('when no job is left to cancel', () => {
      const drained = {
        affected: 0,
        jobsInRun: 2,
        steps: { 'Port Scan': { status: 'dispatched', jobs: 2 } },
      };

      const cancel = async (
        qr: ReturnType<typeof buildQueryRunner>,
        options?: { closeRun: boolean },
      ) => {
        mockDataSource.createQueryRunner.mockReturnValue(qr);
        return service.cancelJobHistory(mockWorkspaceId, mockHistoryId, options);
      };

      it('leaves a run whose jobs all finished for the engine to complete', async () => {
        // The last job committed COMPLETED and `advance` has not run yet:
        // closing the run here would mark its step cancelled and swallow
        // WORKFLOW_END.
        const qr = buildQueryRunner(drained);

        const result = await cancel(qr);

        expect(result).toEqual({ message: RUN_ALREADY_FINISHED_MESSAGE });
        expect(qr.update).not.toHaveBeenCalled();
        expect(qr.commitTransaction).not.toHaveBeenCalled();
        expect(qr.rollbackTransaction).toHaveBeenCalledTimes(1);
      });

      it('changes nothing on a completed run', async () => {
        const qr = buildQueryRunner({
          affected: 0,
          jobsInRun: 1,
          isCompleted: true,
          steps: { 'Port Scan': { status: 'done', jobs: 1 } },
        });

        const result = await cancel(qr);

        expect(result).toEqual({ message: RUN_ALREADY_FINISHED_MESSAGE });
        expect(qr.update).not.toHaveBeenCalled();
      });

      it.each([
        [
          'between two steps',
          {
            ...drained,
            steps: {
              ...drained.steps,
              'HTTP Probe': { status: 'pending', jobs: 0 },
            },
          },
          undefined,
        ],
        ['before its first jobs', { affected: 0, jobsInRun: 0 }, undefined],
        // A banned run: the engine would never complete it.
        ['when the caller asks for it', drained, { closeRun: true }],
      ])('still closes a run %s', async (_name, run, options) => {
        const qr = buildQueryRunner(run);

        const result = await cancel(qr, options);

        expect(result.message).toBe('Cancelled run: 0 job(s) stopped');
        expect(qr.update).toHaveBeenCalledWith(
          JobHistory,
          { id: mockHistoryId },
          expect.objectContaining({ isCompleted: true }),
        );
        expect(qr.commitTransaction).toHaveBeenCalled();
      });
    });

    it('still cancels the jobs of a run deleted after the tenant check', async () => {
      const qr = buildQueryRunner();
      qr.historyBuilder.getOne.mockResolvedValueOnce(null);
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      await service.cancelJobHistory(mockWorkspaceId, mockHistoryId);

      expect(qr.updateBuilder.execute).toHaveBeenCalled();
      expect(qr.update).not.toHaveBeenCalled();
      expect(qr.commitTransaction).toHaveBeenCalled();
    });

    it('throws NotFoundException and rolls back for a history outside the workspace', async () => {
      const qr = buildQueryRunner({ belongsToWorkspace: false });
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      await expect(
        service.cancelJobHistory(mockWorkspaceId, mockHistoryId),
      ).rejects.toThrow(NotFoundError);

      expect(qr.rollbackTransaction).toHaveBeenCalled();
      expect(qr.updateBuilder.execute).not.toHaveBeenCalled();
      expect(qr.update).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for a history that does not exist', async () => {
      const qr = buildQueryRunner({ belongsToWorkspace: false });
      mockDataSource.createQueryRunner.mockReturnValue(qr);

      await expect(
        service.cancelJobHistory(mockWorkspaceId, 'missing-history'),
      ).rejects.toThrow(NotFoundError);
      expect(qr.commitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('deleteJob', () => {
    const mockWorkspaceId = 'workspace-uuid';
    const mockJobId = 'job-uuid';
    const mockJob = {
      id: mockJobId,
      status: JobStatus.COMPLETED,
      workerId: 'worker-uuid',
      retryCount: 0,
      asset: {
        target: {
          id: 'target-uuid',
        },
      },
    };

    it('should successfully delete a job', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          remove: jest.fn().mockResolvedValue(mockJob),
        },
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(mockJob);

      const result = await service.deleteJob(mockWorkspaceId, mockJobId);

      expect(mockJobRepository.createQueryBuilder).toHaveBeenCalledWith('job');
      expect(mockQueryRunner.connect).toHaveBeenCalled();
      expect(mockQueryRunner.startTransaction).toHaveBeenCalled();
      expect(mockQueryRunner.commitTransaction).toHaveBeenCalled();
      expect(result).toEqual({ message: 'Job deleted successfully' });

      // Verify the job was removed
      expect(mockQueryRunner.manager.remove).toHaveBeenCalledWith(mockJob);
    });

    it('should throw NotFoundException when job not found in workspace', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          createQueryBuilder: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null),
        },
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockResolvedValue(null);

      await expect(
        service.deleteJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow(NotFoundError);
      await expect(
        service.deleteJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow('Job not found in workspace');

      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it('should rollback transaction when error occurs', async () => {
      const mockQueryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          createQueryBuilder: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockRejectedValue(new Error('Database error')),
        },
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      mockDataSource.createQueryRunner.mockReturnValue(mockQueryRunner);
      mockJobRepository.getOne.mockRejectedValue(new Error('Database error'));

      await expect(
        service.deleteJob(mockWorkspaceId, mockJobId),
      ).rejects.toThrow('Database error');
      expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    });
  });


  describe('getManyJobs', () => {
    const mockWorkspaceId = 'workspace-uuid';

    beforeEach(() => {
      jest.clearAllMocks();
      mockJobRepository.getManyAndCount = jest
        .fn()
        .mockResolvedValue([[], 0]);
    });

    it('should scope jobs to the workspace using param binding', async () => {
      const result = await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
      } as any);

      expect(mockJobRepository.andWhere).toHaveBeenCalledWith(
        'target.workspaceId = :workspaceId',
        { workspaceId: mockWorkspaceId },
      );
      expect(mockJobRepository.getManyAndCount).toHaveBeenCalled();
      expect(result).toMatchObject({
        data: [],
        total: 0,
        page: 1,
        limit: 10,
      });
    });

    it('should apply the jobStatus filter when a concrete status is given', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
        jobStatus: JobStatus.FAILED,
      } as any);

      expect(mockJobRepository.andWhere).toHaveBeenCalledWith(
        'job.status = :jobStatus',
        { jobStatus: JobStatus.FAILED },
      );
    });

    it('should skip the status filter when jobStatus is "all"', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
        jobStatus: 'all',
      } as any);

      const statusFilters = mockJobRepository.andWhere.mock.calls.filter(
        ([clause]) =>
          typeof clause === 'string' && clause.includes('job.status'),
      );
      expect(statusFilters).toHaveLength(0);
    });

    it('should fall back to createdAt and append an id tiebreaker for unknown sortBy', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: '__proto__',
        sortOrder: 'ASC',
      } as any);

      expect(mockJobRepository.orderBy).toHaveBeenCalledWith(
        'job.createdAt',
        'ASC',
      );
      expect(mockJobRepository.addOrderBy).toHaveBeenCalledWith('job.id', 'ASC');
    });

    it('should pass through whitelisted sortBy values', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'status',
        sortOrder: 'DESC',
      } as any);

      expect(mockJobRepository.orderBy).toHaveBeenCalledWith(
        'job.status',
        'DESC',
      );
    });

    it('should paginate using take/skip', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 3,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
      } as any);

      expect(mockJobRepository.take).toHaveBeenCalledWith(10);
      expect(mockJobRepository.skip).toHaveBeenCalledWith(20);
    });

    it('should hydrate only slim tool columns (id, name, logoUrl) to save bandwidth', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
      } as any);

      expect(mockJobRepository.leftJoin).toHaveBeenCalledWith(
        'job.tool',
        'tool',
      );
      expect(mockJobRepository.addSelect).toHaveBeenCalledWith([
        'tool.id',
        'tool.name',
        'tool.logoUrl',
      ]);
      // The full tool entity must no longer be selected eagerly
      const fullToolSelects = mockJobRepository.leftJoinAndSelect.mock.calls
        .filter(([relation]) => relation === 'job.tool');
      expect(fullToolSelects).toHaveLength(0);
    });

    it('should hydrate only slim asset columns (id, value, targetId) to save bandwidth', async () => {
      await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
      } as any);

      expect(mockJobRepository.leftJoin).toHaveBeenCalledWith(
        'job.asset',
        'asset',
      );
      expect(mockJobRepository.addSelect).toHaveBeenCalledWith([
        'asset.id',
        'asset.value',
        'asset.targetId',
      ]);
      // The full asset entity must no longer be selected eagerly
      const fullAssetSelects = mockJobRepository.leftJoinAndSelect.mock.calls
        .filter(([relation]) => relation === 'job.asset');
      expect(fullAssetSelects).toHaveLength(0);
      // The target join must remain: it backs the tenant workspaceId filter
      expect(mockJobRepository.leftJoin).toHaveBeenCalledWith(
        'asset.target',
        'target',
      );
      // Target columns must not be selected either (bandwidth)
      expect(mockJobRepository.leftJoinAndSelect).not.toHaveBeenCalledWith(
        'asset.target',
        'target',
      );
    });

    it('should mask secrets in the returned job config', async () => {
      mockJobRepository.getManyAndCount.mockResolvedValue([
        [
          {
            id: 'job-1',
            tool: { name: 'acunetix' },
            config: {
              url: 'https://acunetix.local',
              apiKey: 'super-secret-key',
            },
          },
        ],
        1,
      ]);
      mockConnectorRegistryService.getConnector.mockReturnValue({
        configSchema: {
          properties: { apiKey: { type: 'string', 'ui:widget': 'password' } },
        },
      });

      const result = await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
      } as any);

      expect(result.data[0].config).toEqual({
        url: 'https://acunetix.local',
        apiKey: '****-key',
      });
    });

    it('should still mask secret-named config keys when no connector schema resolves', async () => {
      mockJobRepository.getManyAndCount.mockResolvedValue([
        [
          {
            id: 'job-2',
            tool: { name: 'unknown-connector' },
            config: { url: 'https://x.local', password: 'hunter2' },
          },
        ],
        1,
      ]);
      mockConnectorRegistryService.getConnector.mockReturnValue(null);

      const result = await service.getManyJobs(mockWorkspaceId, {
        page: 1,
        limit: 10,
        sortBy: 'createdAt',
        sortOrder: 'DESC',
      } as any);

      expect(result.data[0].config).toEqual({
        url: 'https://x.local',
        password: '****ter2',
      });
    });
  });

  // ── SCREENSHOT live asset-service filter ─────────────────────────────

  describe('getRunJob', () => {
    const workspaceId = 'workspace-uuid';
    const runId = 'run-uuid';
    const jobId = 'job-uuid';

    beforeEach(() => {
      jest.clearAllMocks();
      mockJobRepository.getOne = jest.fn().mockResolvedValue(null);
    });

    it('scopes the lookup to the job, its run and the workspace with bound params', async () => {
      mockJobRepository.getOne.mockResolvedValue({ id: jobId, config: null });

      await service.getRunJob(workspaceId, runId, jobId);

      const wheres = [
        ...mockJobRepository.where.mock.calls,
        ...mockJobRepository.andWhere.mock.calls,
      ];
      expect(wheres).toContainEqual(['job.id = :jobId', { jobId }]);
      expect(wheres).toContainEqual([
        'job.jobHistoryId = :jobHistoryId',
        { jobHistoryId: runId },
      ]);
      expect(wheres).toContainEqual([
        'target.workspaceId = :workspaceId',
        { workspaceId },
      ]);
    });

    it('selects the columns of the detail view, error logs included, and no result or input payload', async () => {
      mockJobRepository.getOne.mockResolvedValue({ id: jobId, config: null });

      await service.getRunJob(workspaceId, runId, jobId);

      const selected = [
        ...mockJobRepository.select.mock.calls,
        ...mockJobRepository.addSelect.mock.calls,
      ].flatMap(([columns]) => columns as string[]);
      expect(selected).toEqual(
        expect.arrayContaining([
          'job.id',
          'job.command',
          'job.config',
          'errorLogs.logMessage',
          'errorLogs.payload',
          'assetService.value',
        ]),
      );
      // Selecting the entity whole would also ship the tool's raw output.
      for (const column of ['job.rawResult', 'job.pathResult', 'job.inputs']) {
        expect(selected).not.toContain(column);
      }
      expect(mockJobRepository.leftJoinAndSelect).not.toHaveBeenCalled();
    });

    it('masks secrets in the config, like the list does', async () => {
      mockJobRepository.getOne.mockResolvedValue({
        id: jobId,
        tool: { name: 'acunetix' },
        config: { url: 'https://acunetix.local', apiKey: 'super-secret-key' },
      });
      mockConnectorRegistryService.getConnector.mockReturnValue({
        configSchema: {
          properties: { apiKey: { type: 'string', 'ui:widget': 'password' } },
        },
      });

      const job = await service.getRunJob(workspaceId, runId, jobId);

      expect(job.config).toEqual({
        url: 'https://acunetix.local',
        apiKey: '****-key',
      });
      expect(JSON.stringify(job)).not.toContain('super-secret-key');
    });

    it('is NotFound for an unknown job or one of another run or workspace', async () => {
      await expect(
        service.getRunJob(workspaceId, runId, jobId),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('failUndispatchableJob', () => {
    it('fails the job for good only while it is still in progress and logs why', async () => {
      await service.failUndispatchableJob('job-1', 'Not dispatched: reason');

      // Retries exhausted: the stale-worker sweep requeues FAILED jobs below
      // JOB_MAX_RETRIES, and a refused dispatch would be refused again.
      // Never lowered, though: a run counter seen again would let a stale
      // cancel stop a later run (#1015).
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        { status: JobStatus.FAILED, retryCount: expect.any(Function) },
      );
      const [, values] = mockJobRepository.update.mock.calls.at(-1) as [
        unknown,
        { retryCount: () => string },
      ];
      expect(values.retryCount()).toBe(
        `GREATEST("retryCount", ${JOB_MAX_RETRIES})`,
      );
      expect(mockJobErrorLogRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          job: { id: 'job-1' },
          logMessage: 'Not dispatched: reason',
        }),
      );
    });
  });

  describe('result reports', () => {
    const queueAdd = () =>
      (service as unknown as { jobResultQueue: { add: jest.Mock } }).jobResultQueue.add;

    beforeEach(() => {
      (mockStorageService as Record<string, unknown>).uploadFile = jest
        .fn()
        .mockResolvedValue({ path: 'job-results/j1.json' });
      queueAdd().mockResolvedValue({ id: 'bull-1', queueName: 'job-result' });
    });

    it('queues the run a category result names', async () => {
      await service.updateResultByCategory(
        'worker-1',
        { jobId: 'j1', error: false, runGeneration: 2 },
        ToolCategory.PORTS_SCANNER,
      );

      expect(queueAdd()).toHaveBeenCalledWith(
        BullMQName.JOB_RESULT,
        expect.objectContaining({ jobId: 'j1', runGeneration: 2 }),
        expect.anything(),
      );
    });

    it('gives a repeated report of a run the same queue id', async () => {
      const report = { jobId: 'j1', error: false, runGeneration: 2 };
      const ids: unknown[] = [];
      for (const [worker, dto] of [
        ['worker-1', report],
        ['worker-1', report],
        ['worker-2', report],
        ['worker-1', { ...report, runGeneration: 3 }],
        ['worker-1', { jobId: 'j1', error: false }],
      ] as const) {
        await service.updateResultByCategory(
          worker,
          dto,
          ToolCategory.PORTS_SCANNER,
        );
        ids.push((queueAdd().mock.lastCall as [string, unknown, { jobId?: string }])[2].jobId);
      }

      expect(ids[1]).toBe(ids[0]);
      expect(new Set(ids.slice(1, 4)).size).toBe(3);
      // An older worker names no run: nothing tells its reports apart.
      expect(ids[4]).toBeUndefined();
    });

    describe('the file of a repeated report', () => {
      const report = { jobId: 'j1', error: false, runGeneration: 2 };
      let getJob: jest.Mock;
      let deleteFile: jest.Mock;

      beforeEach(() => {
        getJob = jest.fn();
        deleteFile = jest.fn().mockResolvedValue(undefined);
        Object.assign((service as unknown as { jobResultQueue: object }).jobResultQueue, { getJob });
        Object.assign(mockStorageService, { deleteFile });
      });

      const send = () =>
        service.updateResultByCategory('worker-1', report, ToolCategory.PORTS_SCANNER);

      it('is deleted while the first one is queued', async () => {
        getJob.mockResolvedValue({ data: { resultRef: 'job-results/first.json' } });
        await send();
        expect(deleteFile).toHaveBeenCalledTimes(1);
        expect(deleteFile).toHaveBeenCalledWith(expect.stringMatching(/^j1-\d+\.json$/), 'job-results');
      });

      it('is kept when the queue took this report', async () => {
        getJob.mockResolvedValue({ data: { resultRef: 'job-results/j1.json' } });
        await send();
        getJob.mockResolvedValue(undefined);
        await send();
        expect(deleteFile).not.toHaveBeenCalled();
      });

      it('does not fail the report when the check fails', async () => {
        getJob.mockRejectedValue(new Error('redis is down'));
        await expect(send()).resolves.toEqual({ jobId: 'bull-1', queueId: 'job-result' });
      });
    });

    it('queues the run a deprecated result names', async () => {
      await service.updateResult('worker-1', {
        jobId: 'j1',
        data: {} as UpdateResultDto['data'],
        runGeneration: 0,
      });

      expect(queueAdd()).toHaveBeenCalledWith(
        BullMQName.JOB_RESULT,
        expect.objectContaining({ jobId: 'j1', runGeneration: 0 }),
        expect.anything(),
      );
    });
  });

  describe('recordPartialResult', () => {
    it('keeps the reason with the errors of the job', async () => {
      await service.recordPartialResult({ id: 'j1' } as Job, 'time limit');

      expect(mockJobErrorLogRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          job: { id: 'j1' },
          logMessage: expect.stringContaining('time limit') as string,
        }),
      );
    });

    it('does not fail a stored result', async () => {
      mockJobErrorLogRepository.save.mockRejectedValueOnce(new Error('db'));

      await expect(
        service.recordPartialResult({ id: 'j1' } as Job, 'time limit'),
      ).resolves.toBeUndefined();
    });
  });

  describe('handleJobError', () => {
    const failing = { id: 'j1', retryCount: 0 } as Job;

    it('leaves a later run of the job alone, error log included', async () => {
      // Cancelled and re-run while this failure was being applied.
      mockJobRepository.update.mockClear();
      mockJobRepository.update.mockResolvedValueOnce({ affected: 0 });
      mockJobRepository.exists.mockResolvedValueOnce(false);
      mockJobErrorLogRepository.save.mockClear();

      await service.handleJobError(
        { jobId: 'j1', data: {} as UpdateResultDto['data'] },
        failing,
        new Error('killed'),
      );

      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'j1', status: JobStatus.IN_PROGRESS, retryCount: 0 },
        expect.objectContaining({ status: JobStatus.FAILED }),
      );
      expect(mockJobRepository.exists).toHaveBeenCalledWith({
        where: { id: 'j1', retryCount: 0 },
      });
      expect(mockJobErrorLogRepository.save).not.toHaveBeenCalled();
    });

    it('fails the job only while it is still in progress and logs the error', async () => {
      mockJobRepository.update.mockClear();
      mockJobErrorLogRepository.findOne.mockResolvedValue(null);

      await service.handleJobError(
        { jobId: 'j1', data: {} as UpdateResultDto['data'] },
        failing,
        new Error('A custom template of this run no longer exists'),
      );

      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'j1', status: JobStatus.IN_PROGRESS, retryCount: 0 },
        expect.objectContaining({ status: JobStatus.FAILED }),
      );
      // Raised in SQL, not from the caller's unlocked read: the run number
      // only ever rises (#1015).
      const [, values] = mockJobRepository.update.mock.calls[0] as [
        unknown,
        { retryCount: unknown },
      ];
      expect(typeof values.retryCount).toBe('function');
      expect((values.retryCount as () => string)()).toBe('"retryCount" + 1');
      expect(mockJobErrorLogRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          logMessage: 'A custom template of this run no longer exists',
        }),
      );
    });
  });

  describe('findJobForUpdate', () => {
    it("loads what a result needs without the run's workflow", async () => {
      // Given
      mockJobRepository.findOne.mockResolvedValue({ id: 'job-1' });

      // When
      await service.findJobForUpdate('worker-1', 'job-1');

      // Then: only the job of this worker that is still running, with the
      // relations the result path reads; no workflow content per result
      const [options] = mockJobRepository.findOne.mock.calls[0] as [
        { where: unknown; relations: Record<string, unknown> },
      ];
      expect(options.where).toEqual({
        workerId: 'worker-1',
        id: 'job-1',
        status: JobStatus.IN_PROGRESS,
      });
      expect(options.relations).toEqual({
        asset: { target: true },
        jobHistory: true,
        tool: true,
        assetService: true,
      });
    });
  });

  describe('createNewJob', () => {
    const mockJobRepo = {
      create: jest
        .fn()
        .mockImplementation((partial: Record<string, unknown>) => ({
          id: 'job-uuid',
          ...partial,
        })),
      insert: jest.fn().mockResolvedValue({ identifiers: [] }),
      save: jest.fn().mockImplementation((job: unknown) => Promise.resolve(job)),
    };

    const apex = { id: 'a-apex', value: 'example.com', isPrimary: true, target: { type: TargetType.DOMAIN } };
    const app = { id: 'a-app', value: 'app.example.com', isPrimary: false, target: { type: TargetType.DOMAIN } };
    const web8443 = { id: 's-8443', assetId: 'a-app', value: 'app.example.com:8443', port: 8443 };

    /** What the step-scope loader returns: apex never probed, app with one web service. */
    const loadedScope = () => ({
      scope: {
        assets: [
          { id: apex.id, value: apex.value, isPrimary: true, targetType: TargetType.DOMAIN },
          { id: app.id, value: app.value, isPrimary: false, targetType: TargetType.DOMAIN },
        ],
        services: new Map([['a-app', [web8443]]]),
        web: new Map([['a-app', [{ ...web8443, scheme: 'https' as const }]]]),
      },
      assets: new Map<string, unknown>([
        [apex.id, apex],
        [app.id, app],
      ]),
      services: new Map<string, unknown>([[web8443.id, web8443]]),
    });

    let load: jest.SpyInstance;
    // The run row as the no-manager insert reads it under its lock.
    let runBuilder: {
      setLock: jest.Mock;
      where: jest.Mock;
      getOne: jest.Mock;
    };
    let txManager: { createQueryBuilder: jest.Mock; getRepository: jest.Mock };

    const tool = (name: string, categories: unknown[]): Tool =>
      ({ id: `tool-${name}`, name, categories, priority: 4 }) as unknown as Tool;
    const nikto = tool('nikto', [
      {
        name: ToolCategory.VULNERABILITIES,
        targetTypes: [TargetType.DOMAIN, TargetType.IP],
        inputs: [DataKind.WEB, DataKind.HOST],
      },
    ]);
    const httpx = tool('httpx', [{ name: ToolCategory.HTTP_PROBE, targetTypes: HOST }]);
    const nmap = tool('nmap', [
      { name: ToolCategory.PORTS_SCANNER, targetTypes: [TargetType.DOMAIN, TargetType.IP] },
      { name: ToolCategory.HTTP_PROBE, targetTypes: [TargetType.DOMAIN] },
    ]);
    const run = (args: Record<string, unknown>) =>
      service.createNewJob({
        workspaceId: 'ws-1',
        workflow: { id: 'wf-1' } as any,
        ...args,
      } as any);

    beforeEach(() => {
      jest.clearAllMocks();
      mockJobHistoryRepository.create = jest.fn().mockReturnValue({ id: 'jh-1' });
      mockJobHistoryRepository.save = jest.fn().mockResolvedValue({ id: 'jh-1' });
      mockConnectorRegistryService.getConnector.mockReturnValue(null);
      mockDataSource.getRepository.mockReturnValue(mockJobRepo);
      runBuilder = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({ id: 'jh-1', isCompleted: false }),
      };
      txManager = {
        createQueryBuilder: jest.fn().mockReturnValue(runBuilder),
        getRepository: jest.fn().mockReturnValue(mockJobRepo),
      };
      mockDataSource.transaction.mockImplementation(
        (work: (m: unknown) => Promise<unknown>) => work(txManager),
      );
      load = jest
        .spyOn((service as any).stepScope, 'load')
        .mockResolvedValue(loadedScope());
    });

    it('creates no job for a banned workspace', async () => {
      mockWorkspacesService.assertNotBanned.mockRejectedValueOnce(
        new ForbiddenError('Workspace is banned: abuse'),
      );

      await expect(run({ tool: nikto, targetIds: ['t-1'] })).rejects.toBeInstanceOf(
        ForbiddenError,
      );

      expect(mockWorkspacesService.assertNotBanned).toHaveBeenCalledWith('ws-1');
      expect(load).not.toHaveBeenCalled();
      expect(mockJobRepo.insert).not.toHaveBeenCalled();
      expect(mockWorkerStreamRegistry.publishJobsAvailable).not.toHaveBeenCalled();
    });

    it("plans the jobs over the scope with the category's inputs", async () => {
      const jobs = await run({ tool: nikto, targetIds: ['t-1'] });

      expect(load).toHaveBeenCalledWith([DataKind.WEB, DataKind.HOST], {
        targetIds: ['t-1'],
        assetIds: undefined,
        assetServiceIds: undefined,
        workspaceId: 'ws-1',
        targetTypes: [TargetType.DOMAIN, TargetType.IP],
      });
      // The apex was never probed: its host. The app: its web service.
      expect(jobs.map((job) => [job.asset, job.assetService])).toEqual([
        [apex, undefined],
        [app, web8443],
      ]);
      expect(jobs.every((job) => job.category === ToolCategory.VULNERABILITIES)).toBe(true);
      expect(mockJobRepo.insert).toHaveBeenCalledTimes(1);
      expect(mockWorkerStreamRegistry.publishJobsAvailable).toHaveBeenCalledWith('ws-1');
    });

    it("runs the step's own input instead of the category's", async () => {
      const jobs = await run({ tool: nikto, input: [DataKind.WEB] });

      expect(load).toHaveBeenCalledWith([DataKind.WEB], expect.anything());
      expect(jobs.map((job) => job.assetService?.id)).toEqual(['s-8443']);
    });

    it('rejects an input the category does not take', async () => {
      await expect(run({ tool: nikto, input: [DataKind.URL] })).rejects.toThrow(
        '"nikto" (vulnerabilities) takes web, host; it cannot take url',
      );
      expect(load).not.toHaveBeenCalled();
    });

    it('stores the connector inputs on the job, the URL in target', async () => {
      mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/nikto' });
      mockToolConfigProfilesService.resolveConfigForJob.mockResolvedValue({ level: 1 });

      const jobs = await run({ tool: nikto });

      expect(jobs.map((job) => job.inputs)).toEqual([
        { target: 'example.com' },
        { target: 'https://app.example.com:8443' },
      ]);
      expect(jobs.every((job) => job.command === undefined)).toBe(true);
    });

    it('stores the connector config sealed, never the decrypted secret', async () => {
      mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/nikto' });
      mockToolConfigProfilesService.resolveConfigForJob.mockResolvedValue({
        apiKey: 'plain-key',
        level: 1,
      });
      mockToolConfigProfilesService.sealJobConfig.mockResolvedValueOnce({
        apiKey: 'v2:dek:sealed',
        level: 1,
      });

      const jobs = await run({ tool: nikto });

      expect(mockToolConfigProfilesService.sealJobConfig).toHaveBeenCalledWith(
        'ws-1',
        'nikto',
        { apiKey: 'plain-key', level: 1 },
      );
      expect(jobs.map((job) => job.config)).toEqual([
        { apiKey: 'v2:dek:sealed', level: 1 },
        { apiKey: 'v2:dek:sealed', level: 1 },
      ]);
    });

    it.each([
      ['a default workflow passes it as defaults, under the profile', 'domain_discovery.yaml', 'defaults'],
      ['a workflow of the user passes it as config, over the profile', 'project-1.yaml', 'config'],
    ])('step config: %s', async (_name, filePath, key) => {
      mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/nikto' });
      mockToolConfigProfilesService.resolveConfigForJob.mockClear();
      mockToolConfigProfilesService.resolveConfigForJob.mockResolvedValue({ level: 1 });

      await run({
        tool: nikto,
        config: { level: 2 },
        workflow: { id: 'wf-1', filePath },
      });

      const [, , ref] =
        mockToolConfigProfilesService.resolveConfigForJob.mock.calls[0];
      expect(ref[key]).toEqual({ level: 2 });
      expect(ref[key === 'config' ? 'defaults' : 'config']).toBeUndefined();
    });

    it('passes the template defaults of a project step under the profile, without template keys', async () => {
      mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/nikto' });
      mockToolConfigProfilesService.resolveConfigForJob.mockClear();
      mockToolConfigProfilesService.resolveConfigForJob.mockResolvedValue({ level: 1 });

      await run({
        tool: nikto,
        defaults: { level: 2, customTemplateIds: ['t-1'] },
        config: { depth: 3 },
        workflow: { id: 'wf-1', filePath: 'project-1.yaml' },
      });

      const [, , ref] =
        mockToolConfigProfilesService.resolveConfigForJob.mock.calls[0];
      expect(ref).toMatchObject({ defaults: { level: 2 }, config: { depth: 3 } });
      expect(ref.defaults).not.toHaveProperty('customTemplateIds');
    });

    describe('connector without a resolved config', () => {
      const naabu = tool('naabu', [{ name: ToolCategory.PORTS_SCANNER, targetTypes: HOST }]);
      const optionalOnly = {
        image: 'ghcr.io/naabu',
        configSchema: { type: 'object', properties: { topPorts: { type: 'string' } } },
      };

      beforeEach(() => {
        mockToolConfigProfilesService.resolveConfigForJob.mockResolvedValue(undefined);
      });

      it('creates the jobs when the schema has only optional fields and no profile exists', async () => {
        mockConnectorRegistryService.getConnector.mockReturnValue(optionalOnly);
        mockConnectorRegistryService.requiresConfig.mockReturnValue(false);

        const jobs = await run({ tool: naabu });

        expect(mockConnectorRegistryService.requiresConfig).toHaveBeenCalledWith('naabu');
        expect(jobs.length).toBeGreaterThan(0);
        expect(mockJobRepo.insert).toHaveBeenCalled();
      });

      it('fails fast when the schema has required fields and no profile exists', async () => {
        mockConnectorRegistryService.getConnector.mockReturnValue({
          ...optionalOnly,
          configSchema: { type: 'object', required: ['apiKey'] },
        });
        mockConnectorRegistryService.requiresConfig.mockReturnValue(true);

        await expect(run({ tool: naabu })).rejects.toThrow(
          'missing/default profile for connector "naabu"',
        );
        expect(mockJobRepo.insert).not.toHaveBeenCalled();
      });
    });

    describe('connector with no node-mode worker in the workspace', () => {
      const NO_NODE_WORKER =
        'No node-mode worker is connected to this workspace. Connectors, including subfinder, httpx, naabu and screenshot, need a worker started with --mode node and access to Docker.';
      const naabu = tool('naabu', [{ name: ToolCategory.PORTS_SCANNER, targetTypes: HOST }]);

      beforeEach(() => {
        mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/naabu' });
        mockToolConfigProfilesService.resolveConfigForJob.mockResolvedValue(undefined);
        mockConnectorRegistryService.requiresConfig.mockReturnValue(false);
        mockToolsService.hasConnectorWorker.mockResolvedValue(false);
      });

      afterEach(() => mockToolsService.hasConnectorWorker.mockResolvedValue(true));

      it('fails the step instead of leaving its jobs pending', async () => {
        await expect(run({ tool: naabu })).rejects.toThrow(NO_NODE_WORKER);

        expect(mockToolsService.hasConnectorWorker).toHaveBeenCalledWith('ws-1', { structuredData: false });
        expect(mockJobRepo.insert).not.toHaveBeenCalled();
        expect(mockJobRepo.save).toHaveBeenCalledWith(
          expect.objectContaining({ status: JobStatus.FAILED, tool: naabu }),
        );
        expect(mockJobErrorLogRepository.save).toHaveBeenCalledWith(
          expect.objectContaining({ logMessage: NO_NODE_WORKER }),
        );
      });

      // The workflow runner marks a step that creates no job as skipped
      // (`no-inputs`); a missing worker must not turn that into a failure.
      it('returns no job, without failing, when nothing in scope fits', async () => {
        load.mockResolvedValue({ scope: { assets: [] }, assets: new Map(), services: new Map() });

        await expect(run({ tool: naabu })).resolves.toEqual([]);

        expect(mockJobRepo.save).not.toHaveBeenCalled();
        expect(mockJobErrorLogRepository.save).not.toHaveBeenCalled();
      });

      it('records the failed job on the run it created, not a second one', async () => {
        await expect(run({ tool: naabu })).rejects.toThrow(NO_NODE_WORKER);

        expect(mockJobHistoryRepository.save).toHaveBeenCalledTimes(1);
        expect(mockJobRepo.save).toHaveBeenCalledWith(
          expect.objectContaining({ status: JobStatus.FAILED, jobHistory: { id: 'jh-1' } }),
        );
      });

      it('asks for a structured-data capable worker for a subdomains step', async () => {
        const subfinder = tool('subfinder', [{ name: ToolCategory.SUBDOMAINS, targetTypes: [TargetType.DOMAIN] }]);
        mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/subfinder' });
        mockToolsService.hasConnectorWorker.mockImplementation(
          (_ws: string, opts?: { structuredData?: boolean }) => Promise.resolve(!opts?.structuredData),
        );

        await expect(run({ tool: subfinder })).rejects.toThrow(
          'No connected node-mode worker in this workspace can run subdomains or http_probe connectors. Upgrade the worker.',
        );
        expect(mockToolsService.hasConnectorWorker).toHaveBeenCalledWith('ws-1', { structuredData: true });
        expect(mockJobRepo.insert).not.toHaveBeenCalled();
      });

      it('asks for a worker that reads finding data for a screenshot step', async () => {
        const screenshot = tool('screenshot', [{ name: ToolCategory.SCREENSHOT, targetTypes: HOST }]);
        mockConnectorRegistryService.getConnector.mockReturnValue({ image: 'ghcr.io/obscura' });
        mockToolsService.hasConnectorWorker.mockImplementation(
          (_ws: string, opts?: { singleDataFromFindings?: boolean }) =>
            Promise.resolve(!opts?.singleDataFromFindings),
        );

        await expect(run({ tool: screenshot })).rejects.toThrow(
          'No connected node-mode worker in this workspace can run screenshot connectors. Upgrade the worker.',
        );
        expect(mockToolsService.hasConnectorWorker).toHaveBeenCalledWith('ws-1', {
          singleDataFromFindings: true,
        });
        expect(mockJobRepo.insert).not.toHaveBeenCalled();
      });

      it('does not ask for the capability for other categories', async () => {
        mockToolsService.hasConnectorWorker.mockResolvedValue(true);

        await run({ tool: naabu });

        expect(mockToolsService.hasConnectorWorker).toHaveBeenCalledWith('ws-1', { structuredData: false });
        expect(mockToolsService.hasConnectorWorker).toHaveBeenCalledTimes(1);
      });

      it('still creates built-in jobs', async () => {
        mockConnectorRegistryService.getConnector.mockReturnValue(null);

        const jobs = await run({ tool: httpx });

        expect(jobs).toHaveLength(1);
        expect(mockToolsService.hasConnectorWorker).not.toHaveBeenCalled();
      });
    });

    it('binds a built-in command to the service, with no stored inputs', async () => {
      const jobs = await run({ tool: httpx });

      expect(load).toHaveBeenCalledWith([DataKind.SERVICE], expect.anything());
      expect(jobs).toHaveLength(1);
      expect(jobs[0].assetService).toBe(web8443);
      expect(jobs[0].inputs).toBeNull();
    });

    it('creates no job when nothing in scope fits (the step is skipped)', async () => {
      load.mockResolvedValue({ scope: { assets: [] }, assets: new Map(), services: new Map() });

      expect(await run({ tool: nikto })).toEqual([]);
      expect(mockJobRepo.insert).not.toHaveBeenCalled();
    });

    it('inserts a big step in chunks of JOB_INSERT_CHUNK', async () => {
      // Given: 2,500 never-probed hosts in scope
      const hosts = Array.from({ length: 2_500 }, (_, i) => ({
        id: `a-${i}`,
        value: `h${i}.example.com`,
        isPrimary: false,
        targetType: TargetType.DOMAIN,
      }));
      load.mockResolvedValue({
        scope: { assets: hosts },
        assets: new Map(hosts.map((host) => [host.id, host])),
        services: new Map(),
      });

      // When
      const jobs = await run({ tool: nikto });

      // Then: three statements, none over the chunk size, every job written once
      const sizes = mockJobRepo.insert.mock.calls.map(
        ([rows]: [unknown[]]) => rows.length,
      );
      expect(sizes).toEqual([1_000, 1_000, 500]);
      expect(jobs).toHaveLength(2_500);
      expect(mockWorkerStreamRegistry.publishJobsAvailable).toHaveBeenCalledTimes(1);
    });

    it('inserts every chunk in one transaction, under the run lock (#1014)', async () => {
      // A cancel between autocommitted chunks left the later ones pending.
      const hosts = Array.from({ length: 1_500 }, (_, i) => ({
        id: `a-${i}`,
        value: `h${i}.example.com`,
        isPrimary: false,
        targetType: TargetType.DOMAIN,
      }));
      load.mockResolvedValue({
        scope: { assets: hosts },
        assets: new Map(hosts.map((host) => [host.id, host])),
        services: new Map(),
      });

      await run({ tool: nikto });

      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      expect(txManager.createQueryBuilder).toHaveBeenCalledWith(
        JobHistory,
        'job_history',
      );
      expect(runBuilder.setLock).toHaveBeenCalledWith(
        'for_no_key_update',
        undefined,
        ['job_history'],
      );
      expect(runBuilder.where).toHaveBeenCalledWith('job_history.id = :id', {
        id: 'jh-1',
      });
      expect(txManager.getRepository).toHaveBeenCalledWith(Job);
      expect(mockJobRepo.insert).toHaveBeenCalledTimes(2);
      expect(runBuilder.getOne.mock.invocationCallOrder[0]).toBeLessThan(
        mockJobRepo.insert.mock.invocationCallOrder[0],
      );
      expect(
        mockDataSource.transaction.mock.invocationCallOrder[0],
      ).toBeLessThan(
        mockWorkerStreamRegistry.publishJobsAvailable.mock.invocationCallOrder[0],
      );
    });

    it('inserts nothing into a run cancelled before its jobs (#1014)', async () => {
      runBuilder.getOne.mockResolvedValue({ id: 'jh-1', isCompleted: true });

      await expect(run({ tool: nikto })).resolves.toEqual([]);

      expect(mockJobRepo.insert).not.toHaveBeenCalled();
      expect(mockWorkerStreamRegistry.publishJobsAvailable).not.toHaveBeenCalled();
    });

    it("writes on the caller's transaction and leaves the hint to the caller", async () => {
      // Given: a caller transaction whose savepoint hands out its own repository
      const txRepo = { insert: jest.fn().mockResolvedValue({ identifiers: [] }) };
      const manager = {
        transaction: jest.fn((work: (m: unknown) => Promise<unknown>) =>
          work({ getRepository: () => txRepo }),
        ),
      };

      // When
      await service.createNewJob(
        { workspaceId: 'ws-1', workflow: { id: 'wf-1' }, tool: nikto } as any,
        { manager: manager as any },
      );

      // Then
      expect(manager.transaction).toHaveBeenCalledTimes(1);
      expect(txRepo.insert).toHaveBeenCalledTimes(1);
      expect(mockJobRepo.insert).not.toHaveBeenCalled();
      // The caller already holds the run lock.
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
      expect(mockWorkerStreamRegistry.publishJobsAvailable).not.toHaveBeenCalled();
    });

    describe('category selection', () => {
      it('defaults the category, its inputs and target types to the first one', async () => {
        const jobs = await run({ tool: nmap });

        expect(load).toHaveBeenCalledWith(
          [DataKind.HOST],
          expect.objectContaining({ targetTypes: [TargetType.DOMAIN, TargetType.IP] }),
        );
        expect(new Set(jobs.map((j) => j.category))).toEqual(new Set([ToolCategory.PORTS_SCANNER]));
      });

      it('uses the requested category for inputs and target types', async () => {
        await run({ tool: nmap, category: ToolCategory.HTTP_PROBE });

        expect(load).toHaveBeenCalledWith(
          [DataKind.SERVICE],
          expect.objectContaining({ targetTypes: [TargetType.DOMAIN] }),
        );
      });

      it('rejects a category the tool does not declare', async () => {
        await expect(run({ tool: nmap, category: ToolCategory.SCREENSHOT })).rejects.toThrow(
          'Tool "nmap" has no category "screenshot"',
        );
      });

      it('treats a category without declared target types as a host scanner', async () => {
        await run({ tool: tool('naabu', [{ name: ToolCategory.PORTS_SCANNER, targetTypes: [] }]) });

        expect(load).toHaveBeenCalledWith(
          [DataKind.HOST],
          expect.objectContaining({ targetTypes: HOST }),
        );
      });
    });

    it('passes the explicit scope of a project run through to the loader', async () => {
      await run({ tool: nikto, assetIds: ['a-1', 'a-2'], assetServiceIds: ['s-1'] });

      expect(load).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ assetIds: ['a-1', 'a-2'], assetServiceIds: ['s-1'], targetIds: undefined }),
      );
    });
  });

});
