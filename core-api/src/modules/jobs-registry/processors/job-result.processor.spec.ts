import { UnrecoverableError } from 'bullmq';
import { JobStatus, ToolCategory, WorkerType } from '@/common/enums/enum';
import { DataAdapterService } from '@/modules/data-adapter/data-adapter.service';
import { StorageService } from '@/modules/storage/storage.service';
import { RedisService } from '@/services/redis/redis.service';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from '@/modules/jobs-registry/entities/job.entity';
import { JobsRegistryService } from '@/modules/jobs-registry/jobs-registry.service';
import { JobResultProcessor } from '@/modules/jobs-registry/processors/job-result.processor';
import { WorkflowRunnerService } from '@/modules/jobs-registry/workflow-runner.service';
import { JOB_RESULT_SYNCED_EVENT } from '@/modules/jobs-registry/job.events';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import type { Tool } from '@/modules/tools/entities/tools.entity';
import { WorkerInstance } from '@/modules/workers/entities/worker.entity';

// No tool is built in; tests that need one swap the module's list.
let mockBuiltInTools: Tool[] = [];
jest.mock('@/modules/tools/tools-provider/built-in-tools', () => ({
  get builtInTools() {
    return mockBuiltInTools;
  },
}));
afterEach(() => {
  mockBuiltInTools = [];
});

describe('JobResultProcessor', () => {
  let processor: JobResultProcessor;
  let storageService: StorageService;

  const mockJobsRegistryService = {
    findJobForUpdate: jest.fn(),
    handleJobError: jest.fn(),
    recordPartialResult: jest.fn(),
  };

  const mockWorkflowRunnerService = {
    onJobTerminal: jest.fn(),
  };

  const mockDataAdapterService = {
    syncData: jest.fn(),
  };

  const mockRedisService = {
    publish: jest.fn(),
  };

  const mockStorageService = {
    readJsonFile: jest.fn(),
    deleteFile: jest.fn(),
  };

  const mockJobRepository = {
    update: jest.fn(),
    manager: { findOne: jest.fn() },
  };

  const mockConnectorRegistry = {
    getConnector: jest.fn((slug: string) =>
      ['subfinder', 'httpx', 'naabu'].includes(slug)
        ? { slug, preinstalled: true }
        : null,
    ),
  };

  const mockEvents = {
    emitAsync: jest.fn(),
  };

  const baseBullJob = {
    data: {
      workerId: 'worker-1',
      jobId: 'job-1',
      resultRef: 'job-results/job-1-1710000000000.json',
    },
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as unknown as Parameters<JobResultProcessor['process']>[0];

  const baseJob = {
    id: 'job-1',
    tool: {
      name: 'http-probe',
      type: WorkerType.PROVIDER,
      categories: [{ name: 'http_probe', targetTypes: [] }],
    },
    category: 'http_probe',
    isSaveData: true,
    isPublishEvent: false,
    jobHistory: { id: 'history-1' },
  } as unknown as Job;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockJobRepository.update.mockResolvedValue({ affected: 1 });
    mockJobRepository.manager.findOne.mockResolvedValue({
      id: 'worker-1',
      singleDataFromFindings: true,
    });
    mockEvents.emitAsync.mockResolvedValue([]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JobResultProcessor,
        {
          provide: JobsRegistryService,
          useValue: mockJobsRegistryService,
        },
        {
          provide: WorkflowRunnerService,
          useValue: mockWorkflowRunnerService,
        },
        {
          provide: DataAdapterService,
          useValue: mockDataAdapterService,
        },
        {
          provide: RedisService,
          useValue: mockRedisService,
        },
        {
          provide: StorageService,
          useValue: mockStorageService,
        },
        {
          provide: getRepositoryToken(Job),
          useValue: mockJobRepository,
        },
        {
          provide: ConnectorRegistryService,
          useValue: mockConnectorRegistry,
        },
        {
          provide: EventEmitter2,
          useValue: mockEvents,
        },
      ],
    }).compile();

    processor = module.get<JobResultProcessor>(JobResultProcessor);
    storageService = module.get<StorageService>(StorageService);
  });

  it('should be defined', () => {
    expect(processor).toBeDefined();
  });

  describe('when the report is of an earlier run of the job', () => {
    // A re-run keeps the job id: retryCount is the run the job is on now.
    const rerunJob = { ...baseJob, retryCount: 1 };
    const reportOfRun = (runGeneration?: number | null) =>
      ({
        ...baseBullJob,
        data: { ...baseBullJob.data, runGeneration },
        attemptsMade: 2,
      }) as unknown as Parameters<JobResultProcessor['process']>[0];

    beforeEach(() => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(rerunJob);
    });

    it.each([
      ['a success', { error: false, payload: [{ url: 'https://a.example.com' }] }],
      ['a failure', { error: true, raw: 'killed' }],
    ])('discards %s without touching the job', async (_name, result) => {
      mockStorageService.readJsonFile.mockResolvedValue(result);

      await processor.process(reportOfRun(0));

      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobRepository.update).not.toHaveBeenCalled();
      expect(mockJobsRegistryService.handleJobError).not.toHaveBeenCalled();
      expect(mockWorkflowRunnerService.onJobTerminal).not.toHaveBeenCalled();
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        'job-1-1710000000000.json',
        'job-results',
      );
    });

    it.each([
      ['of the current run', 1],
      ['of an older worker, which names no run', undefined],
      ['whose run is null', null],
    ])('completes the job for a report %s', async (_name, runGeneration) => {
      mockStorageService.readJsonFile.mockResolvedValue({ error: false });

      await processor.process(reportOfRun(runGeneration));

      // Still conditional on the run read: a cancel and re-run may land while
      // the result is being synced.
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS, retryCount: 1 },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
    });
  });

  describe('when the job is not found', () => {
    it('should delete the orphaned result file instead of leaking it', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(null);

      await processor.process(baseBullJob);

      expect(storageService.deleteFile).toHaveBeenCalledWith(
        'job-1-1710000000000.json',
        'job-results',
      );
      expect(mockStorageService.readJsonFile).not.toHaveBeenCalled();
      expect(mockJobRepository.update).not.toHaveBeenCalled();
    });

    it('should not throw when the orphaned file is already deleted', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(null);
      mockStorageService.deleteFile.mockRejectedValue(
        new Error('File not found'),
      );

      await expect(processor.process(baseBullJob)).resolves.toBeUndefined();
    });
  });

  describe('when the result reports an error', () => {
    it('should handle the error and delete the result file on the last attempt', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({ error: true });
      const lastAttemptBullJob = {
        ...baseBullJob,
        attemptsMade: 2,
      } as unknown as Parameters<JobResultProcessor['process']>[0];

      await expect(processor.process(lastAttemptBullJob)).rejects.toThrow(
        'Job reported error',
      );

      expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        'job-1-1710000000000.json',
        'job-results',
      );
      expect(mockJobRepository.update).not.toHaveBeenCalled();
      // The step is terminal, so the engine must decide what happens to the
      // dependents and whether the run is finished.
      expect(mockWorkflowRunnerService.onJobTerminal).toHaveBeenCalledWith(
        baseJob,
      );
    });

    // BullMQ retries the result processing, so advancing the run here would
    // skip the dependents of a job that may still succeed.
    it('should not advance the run while the result may still be retried', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({ error: true });

      await expect(processor.process(baseBullJob)).rejects.toThrow();

      expect(mockWorkflowRunnerService.onJobTerminal).not.toHaveBeenCalled();
    });

    // Regression: the failure detail the worker collects (executor error,
    // adapter error, tail of the container log) is written into `raw`. Throwing
    // a fixed string discarded it, so the console could only ever show "Job
    // reported error" and an operator had to shell into the worker to find out
    // what actually broke.
    it('should surface the worker failure detail instead of a generic message', async () => {
      const detail =
        'fatal: nmap: cannot resolve "nope.invalid"\n--- container logs (last 100 lines) ---\n' +
        '[runtime] [ERROR] adapter error after 0 result(s) in 3s';
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        error: true,
        raw: detail,
        payload: [],
      });
      const lastAttemptBullJob = {
        ...baseBullJob,
        attemptsMade: 2,
      } as unknown as Parameters<JobResultProcessor['process']>[0];

      await expect(processor.process(lastAttemptBullJob)).rejects.toThrow(
        detail,
      );

      const [, , error] = mockJobsRegistryService.handleJobError.mock
        .calls[0] as [unknown, unknown, Error];
      expect(error.message).toBe(detail);
    });

    // The dialog shows the log's payload next to the message. A hardcoded `{}`
    // rendered an empty "Payload" box, so whatever the connector had collected
    // before failing (here: the open ports it had already parsed) was lost.
    it('should persist the partial payload the connector collected before failing', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        error: true,
        raw: 'nmap exited with code 1',
        payload: [80, 443],
      });
      const lastAttemptBullJob = {
        ...baseBullJob,
        attemptsMade: 2,
      } as unknown as Parameters<JobResultProcessor['process']>[0];

      await expect(processor.process(lastAttemptBullJob)).rejects.toThrow(
        'nmap exited with code 1',
      );

      const [dto] = mockJobsRegistryService.handleJobError.mock.calls[0] as [
        { data: { payload: unknown } },
      ];
      expect(dto.data.payload).toEqual([80, 443]);
    });

    it('should fall back to the generic message when the failure detail is blank', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        error: true,
        raw: '   \n  ',
      });
      const lastAttemptBullJob = {
        ...baseBullJob,
        attemptsMade: 2,
      } as unknown as Parameters<JobResultProcessor['process']>[0];

      await expect(processor.process(lastAttemptBullJob)).rejects.toThrow(
        'Job reported error',
      );
    });
  });

  describe('when the result was posted for another category', () => {
    it('fails the job without syncing the payload through the wrong handler', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({ payload: [{ name: 'x' }] });
      const misrouted = {
        ...baseBullJob,
        data: { ...baseBullJob.data, category: ToolCategory.VULNERABILITIES },
        // First attempt: a mismatch can never succeed, so it must not be retried.
        attemptsMade: 0,
      } as unknown as Parameters<JobResultProcessor['process']>[0];

      const error = await processor.process(misrouted).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toBe(
        'Result posted as "vulnerabilities" but job job-1 runs "http_probe"',
      );
      expect(mockWorkflowRunnerService.onJobTerminal).toHaveBeenCalledWith(baseJob);

      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
      expect(mockJobRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('when processing succeeds for an external tool', () => {
    it('should complete the job and delete the result file', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        error: false,
        raw: null,
        payload: { domains: ['example.com'] },
      });

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: { domains: ['example.com'] },
        job: baseJob,
      });
      // Conditional on IN_PROGRESS so a concurrent cancel is not overwritten
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
      // The workflow engine decides what runs next (or that the run is done).
      expect(mockWorkflowRunnerService.onJobTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1', status: JobStatus.COMPLETED }),
      );
      expect(storageService.deleteFile).toHaveBeenCalledWith(
        'job-1-1710000000000.json',
        'job-results',
      );
    });

    // Regression: a built-in CLI exits 0 with an empty stdout when it finds
    // nothing. Failing the job there turns a normal "nothing here" into a
    // failed step whose dependents are then skipped.
    it('should complete a built-in job that produced no output instead of failing it', async () => {
      // No tool is built in any more; a test-only one exercises the path.
      mockBuiltInTools = [{ name: 'host-probe', parser: JSON.parse } as unknown as Tool];
      const builtInJob = {
        ...baseJob,
        tool: {
          name: 'host-probe',
          type: WorkerType.BUILT_IN,
          categories: [{ name: ToolCategory.SCREENSHOT, targetTypes: [] }],
        },
        category: ToolCategory.SCREENSHOT,
      } as unknown as Job;
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(builtInJob);
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        error: false,
        raw: '',
        payload: undefined,
      });

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
      expect(mockWorkflowRunnerService.onJobTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
    });

    it('should discard the result and spawn nothing when the job was cancelled mid-flight', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        error: false,
        raw: null,
        payload: { domains: ['example.com'] },
      });
      // The bulk cancel flipped the job out of IN_PROGRESS first.
      mockJobRepository.update.mockResolvedValue({ affected: 0 });

      await processor.process(baseBullJob);

      expect(mockWorkflowRunnerService.onJobTerminal).not.toHaveBeenCalled();
      expect(storageService.deleteFile).toHaveBeenCalledWith(
        'job-1-1710000000000.json',
        'job-results',
      );
    });
  });

  describe('when a connector reports subdomains or http_probe items in raw', () => {
    const connectorJob = (category: ToolCategory, name: string) =>
      ({
        ...baseJob,
        tool: { name, type: WorkerType.CONNECTOR, categories: [] },
        category,
      }) as unknown as Job;
    const result = (raw: string, extra: object = {}) =>
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        raw,
        ...extra,
      });

    it('syncs the subdomains array', async () => {
      const job = connectorJob(ToolCategory.SUBDOMAINS, 'subfinder');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      const items = [{ value: 'a.example.com', dnsRecords: { A: ['1.2.3.4'] } }];
      result(JSON.stringify(items), { payload: [] });

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: items,
        job,
      });
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
    });

    it('syncs the httpx object with its snake_case keys intact', async () => {
      const job = connectorJob(ToolCategory.HTTP_PROBE, 'httpx');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      const item = { url: 'https://a.example.com', status_code: 200 };
      result(JSON.stringify([item]));

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: item,
        job,
      });
    });

    it('uses the first http_probe item and warns about the rest', async () => {
      const job = connectorJob(ToolCategory.HTTP_PROBE, 'httpx');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      const warn = jest
        .spyOn(
          (processor as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      result(JSON.stringify([{ status_code: 200 }, { status_code: 404 }]));

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: { status_code: 200 },
        job,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 items'));
    });

    it('prefers the first successful http_probe item over a failed probe', async () => {
      const job = connectorJob(ToolCategory.HTTP_PROBE, 'httpx');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      jest
        .spyOn(
          (processor as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      const ok = { url: 'https://a.example.com:8443', status_code: 200 };
      result(
        JSON.stringify([
          { url: 'http://a.example.com:8443', failed: true },
          { url: 'https://a.example.com:8443' },
          ok,
        ]),
      );

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: ok,
        job,
      });
    });

    it('falls back to the first http_probe item when none succeeded', async () => {
      const job = connectorJob(ToolCategory.HTTP_PROBE, 'httpx');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      jest
        .spyOn(
          (processor as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      const first = { url: 'http://a.example.com', failed: true };
      result(JSON.stringify([first, { url: 'https://a.example.com', failed: true }]));

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: first,
        job,
      });
    });

    it('ignores items that are not plain objects and warns with the count', async () => {
      const job = connectorJob(ToolCategory.SUBDOMAINS, 'subfinder');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      const warn = jest
        .spyOn(
          (processor as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      const item = { value: 'a.example.com' };
      result(JSON.stringify([item, 'junk', 7, null, ['x']]));

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: [item],
        job,
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('ignored 4 non-object items'),
      );
    });

    it.each([
      [ToolCategory.SUBDOMAINS, 'subfinder'],
      [ToolCategory.HTTP_PROBE, 'httpx'],
    ])('completes an empty %s result without syncing', async (category, name) => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        connectorJob(category, name),
      );
      result('[]');

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
    });

    it('prefers a non-empty typed payload over raw', async () => {
      const job = connectorJob(ToolCategory.SUBDOMAINS, 'subfinder');
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      const payload = [{ value: 'p.example.com', dnsRecords: {} }];
      result('[{"value":"r.example.com"}]', { payload });

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: payload,
        job,
      });
    });

    it.each([
      ['absent', undefined],
      ['empty', ''],
      ['null', null],
    ])(
      'fails a preinstalled connector job whose raw is %s (old worker)',
      async (_label, raw) => {
        mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
          connectorJob(ToolCategory.HTTP_PROBE, 'httpx'),
        );
        mockStorageService.readJsonFile.mockResolvedValue({
          jobId: 'job-1',
          raw,
          payload: [],
        });

        const error = await processor
          .process(baseBullJob)
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(UnrecoverableError);
        expect((error as Error).message).toBe(
          'httpx result arrived without structured data; upgrade the worker',
        );
        expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
        expect(mockJobRepository.update).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ status: JobStatus.COMPLETED }),
        );
        expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
      },
    );

    // An older worker sends the CLI's plain output (one host per line), which
    // must not be read as "nothing found".
    it.each([
      ['plain text', 'a.example.com\nb.example.com'],
      ['a JSON value that is not an array', '{"value":"a.example.com"}'],
    ])(
      'fails a preinstalled connector job whose raw is %s (old worker)',
      async (_label, raw) => {
        mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
          connectorJob(ToolCategory.SUBDOMAINS, 'subfinder'),
        );
        result(raw, { payload: [] });

        const error = await processor
          .process(baseBullJob)
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(UnrecoverableError);
        // The parser's reason, plus the likely cause for these categories.
        expect((error as Error).message).toMatch(
          /^subfinder sent an unparseable subdomains result: .+; an older worker sends plain output, upgrade the worker$/,
        );
        expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
        expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
      },
    );

    it('still completes a third-party connector job with no raw', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        connectorJob(ToolCategory.SUBDOMAINS, 'third-party'),
      );
      mockStorageService.readJsonFile.mockResolvedValue({
        jobId: 'job-1',
        payload: [],
      });

      await processor.process(baseBullJob);

      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
    });

    it.each([
      ['a log line', 'resolving 3 hosts'],
      ['a JSON value that is not an array', '{"value":"a.example.com"}'],
    ])(
      'skips the sync and completes the job when raw is %s',
      async (_label, raw) => {
        mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
          connectorJob(ToolCategory.SUBDOMAINS, 'third-party'),
        );
        const warn = jest
          .spyOn(
            (processor as unknown as { logger: { warn: () => void } }).logger,
            'warn',
          )
          .mockImplementation(() => undefined);
        result(raw);

        await processor.process(baseBullJob);

        expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
        expect(mockJobsRegistryService.handleJobError).not.toHaveBeenCalled();
        expect(mockJobRepository.update).toHaveBeenCalledWith(
          { id: 'job-1', status: JobStatus.IN_PROGRESS },
          expect.objectContaining({ status: JobStatus.COMPLETED }),
        );
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('unparseable'),
        );
      },
    );
  });

  describe('when a connector reports a screenshot in raw', () => {
    const screenshotJob = (name = 'obscura') =>
      ({
        ...baseJob,
        tool: { name, type: WorkerType.CONNECTOR, categories: [] },
        category: ToolCategory.SCREENSHOT,
      }) as unknown as Job;
    const preinstalled = () =>
      mockConnectorRegistry.getConnector.mockReturnValueOnce({
        slug: 'obscura',
        preinstalled: true,
      });
    const result = (raw: string | undefined) =>
      mockStorageService.readJsonFile.mockResolvedValue({ jobId: 'job-1', raw });
    const completed = () =>
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        { id: 'job-1', status: JobStatus.IN_PROGRESS },
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );

    it('syncs the payload the built-in screenshot would have synced', async () => {
      const job = screenshotJob();
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      preinstalled();
      const payload = { screenshot: 'aGVsbG8=', url: 'https://a.example.com' };
      result(JSON.stringify(payload));

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({
        data: payload,
        job,
      });
      completed();
    });

    it.each([
      ['an empty screenshot', '{"screenshot":"","url":"https://a.example.com"}'],
      ['an empty raw', ''],
      ['no raw', undefined],
    ])(
      'completes a preinstalled connector job with %s without syncing',
      async (_label, raw) => {
        mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
          screenshotJob(),
        );
        preinstalled();
        result(raw);

        await processor.process(baseBullJob);

        expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
        expect(mockJobsRegistryService.handleJobError).not.toHaveBeenCalled();
        completed();
      },
    );

    // An older worker reads only Result.data, which the connector SDK never
    // sets, so its screenshot result is always empty: a lost image.
    it.each([
      ['no raw', undefined],
      ['an empty raw', ''],
    ])(
      'fails a job with %s from a worker that does not read finding data',
      async (_label, raw) => {
        mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
          screenshotJob(),
        );
        preinstalled();
        mockJobRepository.manager.findOne.mockResolvedValue({
          id: 'worker-1',
          singleDataFromFindings: false,
        });
        result(raw);

        const error = await processor
          .process(baseBullJob)
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(UnrecoverableError);
        expect((error as Error).message).toBe(
          'screenshot result arrived without image data; upgrade the worker',
        );
        expect(mockJobRepository.manager.findOne).toHaveBeenCalledWith(
          WorkerInstance,
          expect.objectContaining({ where: { id: 'worker-1' } }),
        );
        expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
        expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
      },
    );

    it('does not look the worker up when the screenshot arrived', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        screenshotJob(),
      );
      preinstalled();
      result('{"screenshot":"aGVsbG8=","url":"https://a.example.com"}');

      await processor.process(baseBullJob);

      expect(mockJobRepository.manager.findOne).not.toHaveBeenCalled();
      completed();
    });

    it('fails a preinstalled connector job whose raw is not a screenshot', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        screenshotJob(),
      );
      preinstalled();
      result('{"screenshot":7,"url":"https://a.example.com"}');

      const error = await processor
        .process(baseBullJob)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toBe(
        'obscura sent an unparseable screenshot result: Connector screenshot result for job job-1 is invalid: screenshot',
      );
      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
    });

    it('fails a preinstalled connector job whose raw is not JSON with the parse error', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        screenshotJob(),
      );
      preinstalled();
      result('rendering https://a.example.com');

      const error = await processor
        .process(baseBullJob)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toMatch(
        /^obscura sent an unparseable screenshot result: .*JSON/,
      );
      expect((error as Error).message).not.toContain('upgrade the worker');
      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobsRegistryService.handleJobError).toHaveBeenCalled();
    });

    it('logs a page that did not render as no screenshot', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        screenshotJob(),
      );
      preinstalled();
      const log = jest
        .spyOn(
          (processor as unknown as { logger: { log: () => void } }).logger,
          'log',
        )
        .mockImplementation(() => undefined);
      result('{"screenshot":"","url":"https://a.example.com"}');

      await processor.process(baseBullJob);

      expect(log).toHaveBeenCalledWith(
        'Connector obscura returned no screenshot for job job-1; completing with an empty result',
      );
    });

    it('skips the sync of a third-party connector whose raw is not JSON', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(
        screenshotJob('third-party'),
      );
      const warn = jest
        .spyOn(
          (processor as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      result('rendering https://a.example.com');

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).not.toHaveBeenCalled();
      expect(mockJobsRegistryService.handleJobError).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unparseable'));
      completed();
    });
  });

  describe('announcing a synced result', () => {
    const vulnJob = (overrides: Partial<Job> = {}) =>
      ({
        ...baseJob,
        tool: {
          name: 'nuclei',
          type: WorkerType.PROVIDER,
          categories: [{ name: ToolCategory.VULNERABILITIES, targetTypes: [] }],
        },
        category: ToolCategory.VULNERABILITIES,
        ...overrides,
      }) as unknown as Job;

    it('announces the result once the job completed, even with no findings', async () => {
      const job = vulnJob();
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(job);
      mockStorageService.readJsonFile.mockResolvedValue({ error: false, raw: null, payload: [] });
      const before = Date.now();

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalledWith({ data: [], job });
      expect(mockEvents.emitAsync).toHaveBeenCalledTimes(1);
      const [event, payload] = mockEvents.emitAsync.mock.calls[0] as [
        string,
        { job: Job; syncStartedAt: Date },
      ];
      expect(event).toBe(JOB_RESULT_SYNCED_EVENT);
      expect(payload.job).toBe(job);
      expect(payload.syncStartedAt.getTime()).toBeGreaterThanOrEqual(before);
      // After the job is marked completed, before the engine moves the run on
      expect(mockEvents.emitAsync.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockJobRepository.update.mock.invocationCallOrder[0],
      );
      expect(mockEvents.emitAsync.mock.invocationCallOrder[0]).toBeLessThan(
        mockWorkflowRunnerService.onJobTerminal.mock.invocationCallOrder[0],
      );
    });

    it('notes why a result is partial and announces it as such', async () => {
      const reason = 'job time limit of 10m0s reached';
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(vulnJob());
      mockStorageService.readJsonFile.mockResolvedValue({
        error: false,
        payload: [{ name: 'CVE-1' }],
        partialReason: reason,
      });

      await processor.process(baseBullJob);

      expect(mockDataAdapterService.syncData).toHaveBeenCalled();
      expect(mockJobRepository.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: JobStatus.COMPLETED }),
      );
      expect(mockJobsRegistryService.recordPartialResult).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        reason,
      );
      expect(mockEvents.emitAsync).toHaveBeenCalledWith(
        JOB_RESULT_SYNCED_EVENT,
        expect.objectContaining({ partial: true }),
      );
    });

    it('announces nothing when no result was synced', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(vulnJob());
      mockStorageService.readJsonFile.mockResolvedValue({ error: false, raw: null, payload: null });

      await processor.process(baseBullJob);

      expect(mockEvents.emitAsync).not.toHaveBeenCalled();
    });

    it('announces nothing when the job does not save data', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(vulnJob({ isSaveData: false }));
      mockStorageService.readJsonFile.mockResolvedValue({ error: false, raw: null, payload: [] });

      await processor.process(baseBullJob);

      expect(mockEvents.emitAsync).not.toHaveBeenCalled();
    });

    it('announces nothing when the scan failed', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(vulnJob());
      mockStorageService.readJsonFile.mockResolvedValue({ error: true, raw: 'nuclei crashed', payload: [] });
      const lastAttemptBullJob = {
        ...baseBullJob,
        attemptsMade: 2,
      } as unknown as Parameters<JobResultProcessor['process']>[0];

      await expect(processor.process(lastAttemptBullJob)).rejects.toThrow('nuclei crashed');

      expect(mockEvents.emitAsync).not.toHaveBeenCalled();
    });

    it('announces nothing when the job was cancelled mid-flight', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(vulnJob());
      mockStorageService.readJsonFile.mockResolvedValue({ error: false, raw: null, payload: [] });
      mockJobRepository.update.mockResolvedValue({ affected: 0 });

      await processor.process(baseBullJob);

      expect(mockEvents.emitAsync).not.toHaveBeenCalled();
    });

    it('announces any category', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(baseJob);
      mockStorageService.readJsonFile.mockResolvedValue({ error: false, raw: null, payload: [] });

      await processor.process(baseBullJob);

      expect(mockEvents.emitAsync).toHaveBeenCalledTimes(1);
    });

    it('logs a failing listener instead of failing the job', async () => {
      mockJobsRegistryService.findJobForUpdate.mockResolvedValue(vulnJob());
      mockStorageService.readJsonFile.mockResolvedValue({ error: false, raw: null, payload: [] });
      mockEvents.emitAsync.mockRejectedValueOnce(new Error('db down'));

      await expect(processor.process(baseBullJob)).resolves.toBeUndefined();

      expect(mockWorkflowRunnerService.onJobTerminal).toHaveBeenCalled();
      expect(mockJobsRegistryService.handleJobError).not.toHaveBeenCalled();
    });
  });
});
