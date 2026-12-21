import {
  LAST_SEEN_WRITE_INTERVAL_MS,
  USER_EVENT_CHANNEL_PREFIX,
  WORKER_TIMEOUT,
} from '@/common/constants/app.constants';
import { JobStatus, WorkerScope, WorkerType } from '@/common/enums/enum';
import { ConfigService } from '@nestjs/config';

import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull, MoreThan, Not } from 'typeorm';
import type { FindOperator, Repository } from 'typeorm';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { EventBridgeService } from '../event-bridge/publishing/event-bridge.service';
import { Job } from '../jobs-registry/entities/job.entity';
import { InternalNetwork } from '../internal-networks/entities/internal-network.entity';
import { NetworkInterface } from '../internal-networks/entities/network-interface.entity';
import { ToolsService } from '../tools/tools.service';
import { RedisService } from '@/services/redis/redis.service';
import { GeoIpService } from '@/services/geo-ip/geo-ip.service';
import { AliveStreamManager } from './alive-stream-manager.service';
import { WorkerInstance } from './entities/worker.entity';
import { WORKER_NAME_MAX_LENGTH, WorkersService } from './workers.service';
import { WorkerJoinKeyService } from './worker-join-key.service';
import { WorkerTelemetryService } from './worker-telemetry.service';
import { NotFoundError } from '@/common/errors/domain.errors';
import { GrpcWorkerContext } from '@/common/guards/grpc-worker-context.service';

describe('WorkersService', () => {
  let service: WorkersService;
  let mockWorkerInstanceRepository: Partial<Repository<WorkerInstance>>;
  let mockInternalNetworkRepository: Partial<Repository<any>>;
  let mockNetworkInterfaceRepository: Partial<Repository<any>>;
  let mockJobsRegistryService: { repo: Record<string, jest.Mock> };
  let mockJoinKeyService: { consume: jest.Mock };
  let mockConfigService: Partial<ConfigService>;
  let mockToolsService: Partial<ToolsService>;
  let mockRedisService: Partial<RedisService>;
  let mockAliveStreamManager: Partial<AliveStreamManager>;
  let mockConnectorRegistryService: Partial<ConnectorRegistryService>;
  let mockWorkerTelemetryService: Partial<WorkerTelemetryService>;
  let mockEventBridge: { publishSafely: jest.Mock };
  let mockGeoIpService: { getGeoIp: jest.Mock };
  let mockGrpcWorkerContext: { forget: jest.Mock };

  beforeEach(async () => {
    mockWorkerInstanceRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
      getOneOrFail: jest.fn(),
      getMany: jest.fn(),
      getManyAndCount: jest.fn(),
      getRawMany: jest.fn(),
      getRawOne: jest.fn(),
      exists: jest.fn(),
    } as any;

    mockInternalNetworkRepository = {
      findOne: jest.fn(),
    } as any;

    mockNetworkInterfaceRepository = {
      insert: jest.fn(),
    } as any;

    mockJobsRegistryService = {
      repo: {
        createQueryBuilder: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn(),
      },
    };

    mockJoinKeyService = { consume: jest.fn().mockResolvedValue(null) };

    mockConfigService = {
      get: jest.fn(),
    };

    mockToolsService = {
      getBuiltInTools: jest.fn().mockResolvedValue({ data: [] }),
    };

    mockRedisService = {
      publish: jest.fn(),
    };

    mockAliveStreamManager = {
      isActive: jest.fn().mockReturnValue(false),
      register: jest.fn().mockReturnValue('stream-1'),
      unregister: jest.fn(),
      updateAlive: jest.fn(),
      getActiveWorkerIds: jest.fn().mockReturnValue(new Set()),
      getActiveStreamCount: jest.fn().mockReturnValue(0),
    };

    mockConnectorRegistryService = {
      getAllConnectors: jest.fn().mockReturnValue([]),
      getConnector: jest.fn().mockReturnValue(null),
    };

    mockWorkerTelemetryService = {
      get: jest.fn().mockResolvedValue(null),
    };

    mockEventBridge = { publishSafely: jest.fn().mockResolvedValue('1-0') };

    mockGeoIpService = { getGeoIp: jest.fn().mockResolvedValue([]) };
    mockGrpcWorkerContext = { forget: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkersService,
        {
          provide: getRepositoryToken(WorkerInstance),
          useValue: mockWorkerInstanceRepository,
        },
        {
          provide: getRepositoryToken(InternalNetwork),
          useValue: mockInternalNetworkRepository,
        },
        {
          provide: getRepositoryToken(NetworkInterface),
          useValue: mockNetworkInterfaceRepository,
        },
        {
          provide: getRepositoryToken(Job),
          useValue: mockJobsRegistryService.repo,
        },
        {
          provide: WorkerJoinKeyService,
          useValue: mockJoinKeyService,
        },
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
        {
          provide: ToolsService,
          useValue: mockToolsService,
        },
        {
          provide: RedisService,
          useValue: mockRedisService,
        },
        {
          provide: AliveStreamManager,
          useValue: mockAliveStreamManager,
        },
        {
          provide: ConnectorRegistryService,
          useValue: mockConnectorRegistryService,
        },
        {
          provide: WorkerTelemetryService,
          useValue: mockWorkerTelemetryService,
        },
        {
          provide: EventBridgeService,
          useValue: mockEventBridge,
        },
        {
          provide: GeoIpService,
          useValue: mockGeoIpService,
        },
        { provide: GrpcWorkerContext, useValue: mockGrpcWorkerContext },
      ],
    }).compile();

    service = module.get<WorkersService>(WorkersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findUpstreamRouting', () => {
    it('reads the routing fields from the database, uncached', async () => {
      const row = { id: 'w-1', type: WorkerType.BUILT_IN, upstreamProxyCapable: false, encryptionPublicKey: 'k' };
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(row);

      await expect(service.findUpstreamRouting('w-1')).resolves.toBe(row);

      const [options] = (mockWorkerInstanceRepository.findOne as jest.Mock).mock.calls[0];
      expect(options).toEqual({
        where: { id: 'w-1' },
        select: ['id', 'type', 'upstreamProxyCapable', 'encryptionPublicKey'],
      });
    });
  });

  describe('countUpstreamEligible', () => {
    it('counts capable, keyed, recently seen non-provider workers of the workspace or the cloud', async () => {
      const now = new Date('2026-12-07T12:00:00Z').getTime();
      jest.spyOn(Date, 'now').mockReturnValue(now);
      mockWorkerInstanceRepository.count = jest.fn().mockResolvedValue(4);

      await expect(service.countUpstreamEligible('ws-1')).resolves.toBe(4);

      const { where } = (mockWorkerInstanceRepository.count as jest.Mock).mock
        .calls[0][0];
      const common = {
        type: Not(WorkerType.PROVIDER),
        upstreamProxyCapable: true,
        encryptionPublicKey: Not(IsNull()),
        lastSeenAt: MoreThan(new Date(now - 5 * 60_000)),
      };
      expect(where).toEqual([
        { workspaceId: 'ws-1', ...common },
        { scope: WorkerScope.CLOUD, ...common },
      ]);
      (Date.now as jest.Mock).mockRestore();
    });
  });

  describe('removeWorker', () => {
    const worker = {
      id: 'worker-1',
      token: 'worker-token',
      scope: WorkerScope.WORKSPACE,
      workspaceId: 'ws-1',
    } as WorkerInstance;

    it('looks the worker up only among the workspace-scoped workers of the workspace', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.removeWorker('worker-1', 'ws-1')).rejects.toThrow(
        NotFoundError,
      );

      expect(mockWorkerInstanceRepository.findOne).toHaveBeenCalledWith({
        where: { id: 'worker-1', workspaceId: 'ws-1', scope: WorkerScope.WORKSPACE },
      });
      expect(mockJobsRegistryService.repo.execute).not.toHaveBeenCalled();
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
    });

    it('releases the running jobs, then deletes the row so its token stops working', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(worker);
      (mockWorkerInstanceRepository.delete as jest.Mock).mockResolvedValue({
        affected: 1,
      });

      await expect(service.removeWorker('worker-1', 'ws-1')).resolves.toEqual({
        message: 'Worker removed',
      });

      expect(mockJobsRegistryService.repo.where).toHaveBeenCalledWith(
        'jobs."workerId" = :id',
        { id: 'worker-1' },
      );
      expect(mockWorkerInstanceRepository.delete).toHaveBeenCalledWith('worker-1');
      expect(
        mockJobsRegistryService.repo.execute.mock.invocationCallOrder[0],
      ).toBeLessThan(
        (mockWorkerInstanceRepository.delete as jest.Mock).mock
          .invocationCallOrder[0],
      );
    });
  });

  describe('removeGlobalWorker', () => {
    const worker = {
      id: 'worker-1',
      token: 'worker-token',
      scope: WorkerScope.CLOUD,
      type: WorkerType.BUILT_IN,
      workspaceId: null,
    } as unknown as WorkerInstance;

    it('removeGlobalWorker releases jobs and deletes a cloud-scope worker', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(worker);
      (mockWorkerInstanceRepository.delete as jest.Mock).mockResolvedValue({
        affected: 1,
      });

      await expect(service.removeGlobalWorker('worker-1')).resolves.toEqual({
        message: 'Worker removed',
      });

      expect(mockWorkerInstanceRepository.findOne).toHaveBeenCalledWith({
        where: { id: 'worker-1', scope: WorkerScope.CLOUD },
      });
      expect(mockJobsRegistryService.repo.where).toHaveBeenCalledWith(
        'jobs."workerId" = :id',
        { id: 'worker-1' },
      );
      expect(mockWorkerInstanceRepository.delete).toHaveBeenCalledWith('worker-1');
      expect(
        mockJobsRegistryService.repo.execute.mock.invocationCallOrder[0],
      ).toBeLessThan(
        (mockWorkerInstanceRepository.delete as jest.Mock).mock
          .invocationCallOrder[0],
      );
    });

    it('removeGlobalWorker throws NotFoundError for a workspace worker or an unknown id', async () => {
      // The lookup is restricted to cloud scope, so a workspace worker's id
      // finds nothing, exactly like an unknown one.
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.removeGlobalWorker('worker-1')).rejects.toThrow(
        NotFoundError,
      );

      expect(mockJobsRegistryService.repo.execute).not.toHaveBeenCalled();
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
    });
  });

  describe('autoCleanupWorkersAndJobs', () => {
    it('sweeps stale workers of every scope only while they hold a running job', async () => {
      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([]);
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();

      const [{ where }] = (mockWorkerInstanceRepository.find as jest.Mock).mock
        .calls[0] as [{ where: Record<string, unknown> }];
      expect(Array.isArray(where)).toBe(false);
      expect(where).not.toHaveProperty('scope');
      expect(where).toHaveProperty('lastSeenAt');
      const runningJobs = where.id as FindOperator<string>;
      expect(runningJobs.type).toBe('raw');
      expect(runningJobs.getSql?.('"w"."id"')).toContain(
        'j."workerId" = CAST("w"."id" AS text)',
      );
      expect(runningJobs.objectLiteralParameters).toEqual({
        runningJobStatus: JobStatus.IN_PROGRESS,
      });
    });

    it('retains a workspace identity across timeout sweeps and resumes with its saved token', async () => {
      const worker = {
        id: 'persistent-worker',
        token: 'persisted-token',
        scope: WorkerScope.WORKSPACE,
        workspaceId: 'ws-1',
        encryptionPublicKey: 'registered-public-key',
        runMode: null,
        lastSeenAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      } as WorkerInstance;
      const registrations = new Map([[worker.id, worker]]);
      (mockWorkerInstanceRepository.find as jest.Mock).mockImplementation(
        () => Promise.resolve([...registrations.values()]),
      );
      (mockWorkerInstanceRepository.delete as jest.Mock).mockImplementation(
        (id: string) => Promise.resolve({ affected: registrations.delete(id) ? 1 : 0 }),
      );
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        ({ where }: { where: { token?: string; id?: string } }) =>
          Promise.resolve([...registrations.values()].find((entry) =>
            where.token ? entry.token === where.token : entry.id === where.id,
          ) ?? null),
      );
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();
      await service.autoCleanupWorkersAndJobs();

      // An offline node's work must be recoverable by another worker even
      // though its identity remains available for a later authenticated join.
      expect(mockJobsRegistryService.repo.execute).toHaveBeenCalledTimes(2);
      expect(mockJobsRegistryService.repo.where).toHaveBeenCalledWith(
        'jobs."workerId" = :id', { id: worker.id },
      );
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).not.toHaveBeenCalled();
      expect(await service.validateWorkerToken(worker.token)).toBe(worker);

      const resumed = await service.join({
        apiKey: 'already-consumed-join-key', token: worker.token,
      });

      expect(resumed).toMatchObject({
        id: worker.id,
        token: worker.token,
        workspaceId: worker.workspaceId,
        encryptionPublicKey: worker.encryptionPublicKey,
      });
      expect(mockWorkerInstanceRepository.save).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.rejoined,
        expect.objectContaining({ resourceId: worker.id, workspaceId: 'ws-1' }),
        expect.anything(),
      );
    });

    it('resumes a retained global worker with its saved token after the timeout', async () => {
      const worker = {
        id: 'global-worker',
        token: 'global-token',
        scope: WorkerScope.CLOUD,
        type: WorkerType.BUILT_IN,
        workspaceId: null,
        runMode: null,
        lastSeenAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      } as unknown as WorkerInstance;
      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([worker]);
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(worker);
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();

      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
      const resumed = await service.join({
        apiKey: 'already-consumed-join-key',
        token: worker.token,
      });
      expect(resumed).toMatchObject({ id: worker.id, token: worker.token });
      expect(mockWorkerInstanceRepository.save).not.toHaveBeenCalled();
    });

    it("releases a stale global worker's jobs and keeps its row", async () => {
      const staleWorker = {
        id: 'worker-1',
        scope: WorkerScope.CLOUD,
        type: WorkerType.BUILT_IN,
        workspaceId: null,
        lastSeenAt: new Date(Date.now() - 120000),
      } as unknown as WorkerInstance;

      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([
        staleWorker,
      ]);
      (mockAliveStreamManager.isActive as jest.Mock).mockReturnValue(false);

      // Mock workerLeave dependencies
      (mockJobsRegistryService.repo as any).execute = jest.fn();
      (mockWorkerInstanceRepository.delete as jest.Mock).mockResolvedValue({
        affected: 1,
      });
      // Mock resetStuckAndFailedJobs
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();

      expect(mockAliveStreamManager.isActive).toHaveBeenCalledWith('worker-1');
      expect(mockJobsRegistryService.repo.where).toHaveBeenCalledWith(
        'jobs."workerId" = :id',
        { id: 'worker-1' },
      );
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
    });

    it('should skip stale workers that have active streams', async () => {
      const staleWorker = {
        id: 'worker-1',
        lastSeenAt: new Date(Date.now() - 120000),
      } as WorkerInstance;

      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([
        staleWorker,
      ]);
      (mockAliveStreamManager.isActive as jest.Mock).mockReturnValue(true);

      // Mock resetStuckAndFailedJobs
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();

      expect(mockAliveStreamManager.isActive).toHaveBeenCalledWith('worker-1');
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
    });

    it('should handle mixed workers: some active, some stale', async () => {
      const activeStreamWorker = {
        id: 'worker-1',
        lastSeenAt: new Date(Date.now() - 120000),
      } as WorkerInstance;
      const trulyStaleWorker = {
        id: 'worker-2',
        lastSeenAt: new Date(Date.now() - 120000),
      } as WorkerInstance;

      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([
        activeStreamWorker,
        trulyStaleWorker,
      ]);
      (mockAliveStreamManager.isActive as jest.Mock)
        .mockReturnValueOnce(true) // worker-1 has active stream
        .mockReturnValueOnce(false); // worker-2 does not

      // Mock workerLeave dependencies
      (mockJobsRegistryService.repo as any).execute = jest.fn();
      (mockWorkerInstanceRepository.delete as jest.Mock).mockResolvedValue({
        affected: 1,
      });
      // Mock resetStuckAndFailedJobs
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();

      expect(mockJobsRegistryService.repo.where).toHaveBeenCalledTimes(1);
      expect(mockJobsRegistryService.repo.where).toHaveBeenCalledWith(
        'jobs."workerId" = :id',
        { id: 'worker-2' },
      );
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
    });

    it('should handle no stale workers', async () => {
      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([]);

      // Mock resetStuckAndFailedJobs
      (mockWorkerInstanceRepository.manager as any) = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.autoCleanupWorkersAndJobs();

      expect(mockAliveStreamManager.isActive).not.toHaveBeenCalled();
      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
    });
  });

  describe('requeue of stuck and failed jobs', () => {
    /**
     * Drives `autoCleanupWorkersAndJobs` with no stale workers and captures the
     * requeue SQL — the only place these rules live.
     */
    const captureRequeueSql = async () => {
      const query = jest.fn().mockResolvedValue(undefined);
      (mockWorkerInstanceRepository as any).manager = { query };
      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([]);

      await service.autoCleanupWorkersAndJobs();

      return String(query.mock.calls[0][0]);
    };

    it('requeues IN_PROGRESS jobs whose worker row is gone', async () => {
      const sql = await captureRequeueSql();

      expect(sql).toContain(`j.status = '${JobStatus.IN_PROGRESS}'`);
      expect(sql).toContain('SELECT id FROM workers');
      expect(sql).toContain(`status = '${JobStatus.PENDING}'`);
      expect(sql).toContain('"workerId" = NULL');
    });

    it('never requeues a job with no asset, because nothing can ever claim it', async () => {
      // getNextJob INNER JOINs assets, so an asset-less job — what
      // persistFailedConfigJob writes when a config profile is orphaned — can
      // never be picked up. Requeueing it left the row PENDING forever and
      // pinned its run at "in progress", because no execution could finish it.
      const sql = await captureRequeueSql();

      expect(sql).toContain('j."assetId" IS NOT NULL');
    });

    it('leaves FAILED jobs untouched once their retries are spent', async () => {
      // They used to be matched by the WHERE and rewritten to the same value on
      // every sweep, which only produced dead tuples.
      const sql = await captureRequeueSql();

      expect(sql).toContain('j."retryCount" < 4');
      expect(sql).not.toContain('ELSE j.status');
    });
  });

  describe('join - runMode', () => {
    beforeEach(() => {
      // Default config: no cloud key
      (mockConfigService.get as jest.Mock).mockImplementation((key: string) => {
        if (key === 'OASM_CLOUD_APIKEY') return '';
        return undefined;
      });
    });

    it('should save runMode "node" when join with numeric mode=2', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-1',
        workspaceId: 'ws-1',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.save as jest.Mock).mockImplementation(
        (data: Record<string, unknown>) => data,
      );
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token) return null;
          return { id: 'w-1', token: 'tok-new', runMode: 'node' };
        },
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      const result = await service.join({
        apiKey: 'api-key-1',
        metadata: { name: 'test', os: 'linux', mode: 2 },
      });

      const saveCall = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saveCall.runMode).toBe('node');
      expect(result.runMode).toBe('node');
    });

    it('should save runMode "node" when join with enum-string mode (grpc enums:String)', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-1',
        workspaceId: 'ws-1',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.save as jest.Mock).mockImplementation(
        (data: Record<string, unknown>) => data,
      );
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token) return null;
          return { id: 'w-1', token: 'tok-new', runMode: 'node' };
        },
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      const result = await service.join({
        apiKey: 'api-key-1',
        metadata: { name: 'test', os: 'linux', mode: 'WORKER_RUN_MODE_NODE' },
      });

      const saveCall = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saveCall.runMode).toBe('node');
      expect(result.runMode).toBe('node');
    });

    it('should save runMode "cli" when join with numeric mode=1', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-1',
        workspaceId: 'ws-1',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.save as jest.Mock).mockImplementation(
        (data: Record<string, unknown>) => data,
      );
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token) return null;
          return { id: 'w-1', token: 'tok-new', runMode: 'cli' };
        },
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      const result = await service.join({
        apiKey: 'api-key-1',
        metadata: { name: 'test', os: 'linux', mode: 1 },
      });

      const saveCall = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saveCall.runMode).toBe('cli');
      expect(result.runMode).toBe('cli');
    });

    it('should save runMode null when join with no mode (legacy worker)', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-1',
        workspaceId: 'ws-1',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.save as jest.Mock).mockImplementation(
        (data: Record<string, unknown>) => data,
      );
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token) return null;
          return { id: 'w-1', token: 'tok-new', runMode: null };
        },
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      const result = await service.join({
        apiKey: 'api-key-1',
        metadata: { name: 'test', os: 'linux' },
        // mode is undefined — legacy worker
      });

      const saveCall = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saveCall.runMode).toBeNull();
      expect(result.runMode).toBeNull();
    });

    it('should update runMode on token rejoin when mode changed', async () => {
      const existingWorker = {
        id: 'w-existing',
        token: 'tok-existing',
        runMode: 'cli',
      };
      const updatedWorker = {
        ...existingWorker,
        runMode: 'node',
      };
      // The join key was consumed on the first join; the token alone resumes.
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token === 'tok-existing') return existingWorker;
          if (where?.id === 'w-existing') return updatedWorker;
          return null;
        },
      );
      (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(
        undefined,
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      const result = await service.join({
        apiKey: 'api-key-1',
        token: 'tok-existing',
        metadata: { name: 'test', os: 'linux', mode: 2 },
      });

      expect(mockWorkerInstanceRepository.update).toHaveBeenCalledWith(
        { id: 'w-existing' },
        expect.objectContaining({ runMode: 'node' }),
      );
      expect(result.runMode).toBe('node');
    });

    const mockTokenRejoin = (existingWorker: Record<string, unknown>) => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token === existingWorker.token) return existingWorker;
          if (where?.id === existingWorker.id) return existingWorker;
          return null;
        },
      );
      (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(
        undefined,
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };
    };

    it('renames the worker on token rejoin when it reports a new name', async () => {
      mockTokenRejoin({
        id: 'w-existing',
        token: 'tok-existing',
        name: 'old-host',
        runMode: 'node',
      });

      await service.join({
        apiKey: 'api-key-1',
        token: 'tok-existing',
        metadata: { name: '  scanner-eu-1 ', os: 'linux', mode: 2 },
      });

      expect(mockWorkerInstanceRepository.update).toHaveBeenCalledWith(
        { id: 'w-existing' },
        expect.objectContaining({ name: 'scanner-eu-1' }),
      );
    });

    it('keeps the stored name on token rejoin when the reported name is blank', async () => {
      mockTokenRejoin({
        id: 'w-existing',
        token: 'tok-existing',
        name: 'scanner-eu-1',
        runMode: 'node',
      });

      await service.join({
        apiKey: 'api-key-1',
        token: 'tok-existing',
        metadata: { name: '   ', os: 'linux', mode: 2 },
      });

      expect(mockWorkerInstanceRepository.update).not.toHaveBeenCalledWith(
        { id: 'w-existing' },
        expect.objectContaining({ name: expect.anything() }),
      );
    });

    it('caps an over-long reported name when creating a worker', async () => {
      (mockConfigService.get as jest.Mock).mockReturnValue('cloud-key');
      (mockWorkerInstanceRepository.save as jest.Mock).mockResolvedValue(
        undefined,
      );
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-new',
      });

      await service.join({
        apiKey: 'cloud-key',
        metadata: { name: 'x'.repeat(500), os: 'linux', mode: 2 },
      });

      const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0] as { name: string };
      expect(saved.name).toHaveLength(WORKER_NAME_MAX_LENGTH);
    });

    it('should NOT update runMode on token rejoin when mode unchanged', async () => {
      const existingWorker = {
        id: 'w-existing',
        token: 'tok-existing',
        runMode: 'node',
      };
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: Record<string, unknown>) => {
          const where = opts.where as Record<string, unknown> | undefined;
          if (where?.token === 'tok-existing') return existingWorker;
          return null;
        },
      );
      (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(
        undefined,
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };

      await service.join({
        apiKey: 'api-key-1',
        token: 'tok-existing',
        metadata: { name: 'test', os: 'linux', mode: 2 },
      });

      expect(mockWorkerInstanceRepository.update).not.toHaveBeenCalledWith(
        { id: 'w-existing' },
        expect.objectContaining({ runMode: expect.anything() }),
      );
    });
  });

  describe('join - one-time join keys', () => {
    beforeEach(() => {
      (mockConfigService.get as jest.Mock).mockImplementation((key: string) =>
        key === 'OASM_CLOUD_APIKEY' ? 'cloud-key' : undefined,
      );
      (mockWorkerInstanceRepository.save as jest.Mock).mockImplementation(
        (data: Record<string, unknown>) => data,
      );
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };
    });

    it('creates a workspace worker for the key and announces it with joinKeyId', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-1',
        workspaceId: 'ws-1',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-1',
        workspaceId: 'ws-1',
      });

      await service.join({ apiKey: 'join-key-1' });

      expect(mockJoinKeyService.consume).toHaveBeenCalledWith('join-key-1');
      const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saved).toMatchObject({
        type: WorkerType.BUILT_IN,
        scope: WorkerScope.WORKSPACE,
        workspace: { id: 'ws-1' },
      });
      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.joined,
        expect.objectContaining({
          workspaceId: 'ws-1',
          resourceId: 'w-1',
          metadata: { joinKeyId: 'jk-1' },
        }),
        expect.anything(),
      );
    });

    describe('encryption key', () => {
      // A valid uncompressed P-256 point (the worker sealing fixture's key).
      const workerKey = Buffer.from(
        '048f2c1839582ec03f19e8d7c573e64ee1b4d53a6f89647491e3ecc54fbe5623cdce67bd25f51b6a46593576ebdfef573b5f4e95cb4ca8874de3e7b413037fd712',
        'hex',
      );
      const rejoinAs = (stored: string | null) => {
        const worker = { id: 'w-1', token: 'tok-1', encryptionPublicKey: stored };
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(worker);
        (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(undefined);
      };
      const updatedFields = () =>
        (mockWorkerInstanceRepository.update as jest.Mock).mock.calls.map(
          ([, fields]: [unknown, Record<string, unknown>]) => fields,
        );

      it('stores the key of a new worker', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', encryptionPublicKey: workerKey });

        const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0];
        expect(saved.encryptionPublicKey).toBe(workerKey.toString('base64'));
      });

      it('enrolls the key of an existing worker that had none (upgraded worker)', async () => {
        rejoinAs(null);

        await service.join({ apiKey: 'x', token: 'tok-1', encryptionPublicKey: workerKey });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ encryptionPublicKey: workerKey.toString('base64') }),
        );
      });

      it('never replaces a registered key: a stolen token must not swap in its own', async () => {
        rejoinAs('registered-key');

        await service.join({ apiKey: 'x', token: 'tok-1', encryptionPublicKey: workerKey });

        for (const fields of updatedFields()) {
          expect(fields).not.toHaveProperty('encryptionPublicKey');
        }
      });

      it('ignores a malformed key', async () => {
        rejoinAs(null);

        await service.join({ apiKey: 'x', token: 'tok-1', encryptionPublicKey: Buffer.alloc(65) });

        for (const fields of updatedFields()) {
          expect(fields).not.toHaveProperty('encryptionPublicKey');
        }
      });
    });

    describe('upstream proxy capability', () => {
      const rejoinAs = (upstreamProxyCapable: boolean) => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-1',
          token: 'tok-1',
          upstreamProxyCapable,
        });
        (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(undefined);
      };
      const updatedFields = () =>
        (mockWorkerInstanceRepository.update as jest.Mock).mock.calls.map(
          ([, fields]: [unknown, Record<string, unknown>]) => fields,
        );

      it('join stores upstream capability', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', upstreamProxy: true });

        const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0];
        expect(saved.upstreamProxyCapable).toBe(true);
      });

      it('stores a cloud worker without the capability as not capable', async () => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-cloud' });

        await service.join({ apiKey: 'cloud-key' });

        const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0];
        expect(saved.upstreamProxyCapable).toBe(false);
      });

      it('rejoin overwrites capability to false', async () => {
        // A downgraded build stops reporting it: unlike the key, it is not sticky
        rejoinAs(true);

        await service.join({ apiKey: 'x', token: 'tok-1' });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ upstreamProxyCapable: false }),
        );
      });

      it('rejoin true to false evicts the cached worker entity', async () => {
        rejoinAs(true);

        await service.join({ apiKey: 'x', token: 'tok-1' });

        expect(mockGrpcWorkerContext.forget).toHaveBeenCalledWith('tok-1');
      });

      it('keeps the cache when the capability does not drop', async () => {
        rejoinAs(false);

        await service.join({ apiKey: 'x', token: 'tok-1', upstreamProxy: true });

        expect(mockGrpcWorkerContext.forget).not.toHaveBeenCalled();
      });

      it('rejoin records a newly reported capability', async () => {
        rejoinAs(false);

        await service.join({ apiKey: 'x', token: 'tok-1', upstreamProxy: true });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ upstreamProxyCapable: true }),
        );
      });

      describe('with a global join key', () => {
        beforeEach(() => {
          mockJoinKeyService.consume.mockResolvedValue({
            id: 'gk-1',
            scope: WorkerScope.CLOUD,
            createdBy: 'admin-1',
          });
        });

        it('stores the capability on a new global worker', async () => {
          (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-g' });

          await service.join({ apiKey: 'global-key', upstreamProxy: true });

          const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0];
          expect(saved.upstreamProxyCapable).toBe(true);
        });

        it('records the capability when a global worker rejoins', async () => {
          (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
            id: 'w-1',
            token: 'tok-1',
            scope: WorkerScope.CLOUD,
            type: WorkerType.BUILT_IN,
            upstreamProxyCapable: false,
          });
          (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(undefined);

          await service.join({ apiKey: 'global-key', token: 'tok-1', upstreamProxy: true });

          expect(updatedFields()).toContainEqual(
            expect.objectContaining({ upstreamProxyCapable: true }),
          );
        });
      });
    });

    describe('structured connector data capability', () => {
      const savedRow = () =>
        (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      const updatedFields = () =>
        (mockWorkerInstanceRepository.update as jest.Mock).mock.calls.map(
          ([, fields]: [unknown, Record<string, unknown>]) => fields,
        );
      const rejoinAs = (worker: Record<string, unknown>) => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-1',
          token: 'tok-1',
          ...worker,
        });
        (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(undefined);
      };

      it('a workspace worker that reports it is stored as capable', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', structuredConnectorData: true });

        expect(savedRow().structuredConnectorData).toBe(true);
      });

      it('an older worker that does not report it is stored as not capable', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1' });

        expect(savedRow().structuredConnectorData).toBe(false);
      });

      it('a cloud worker stores it', async () => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-cloud' });

        await service.join({ apiKey: 'cloud-key', structuredConnectorData: true });

        expect(savedRow().structuredConnectorData).toBe(true);
      });

      // Global workers run connectors too; leaving them at false would keep
      // every subdomains/http_probe job away from them.
      it('a global worker stores it on create and on rejoin', async () => {
        mockJoinKeyService.consume.mockResolvedValue({
          id: 'gk-1',
          scope: WorkerScope.CLOUD,
          createdBy: 'admin-1',
        });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-g' });

        await service.join({ apiKey: 'global-key', structuredConnectorData: true });
        expect(savedRow().structuredConnectorData).toBe(true);

        mockJoinKeyService.consume.mockResolvedValue({
          id: 'gk-2',
          scope: WorkerScope.CLOUD,
          createdBy: 'admin-1',
        });
        rejoinAs({
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
          structuredConnectorData: false,
        });

        await service.join({ apiKey: 'global-key-2', token: 'tok-1', structuredConnectorData: true });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ structuredConnectorData: true }),
        );
      });

      it('a token rejoin follows what the build reports now', async () => {
        rejoinAs({ structuredConnectorData: true });

        await service.join({ apiKey: 'x', token: 'tok-1' });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ structuredConnectorData: false }),
        );
      });
    });

    describe('single data from findings capability', () => {
      const savedRow = () =>
        (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      const updatedFields = () =>
        (mockWorkerInstanceRepository.update as jest.Mock).mock.calls.map(
          ([, fields]: [unknown, Record<string, unknown>]) => fields,
        );
      const rejoinAs = (worker: Record<string, unknown>) => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-1',
          token: 'tok-1',
          ...worker,
        });
        (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(undefined);
      };

      it('a workspace worker that reports it is stored as capable', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', singleDataFromFindings: true });

        expect(savedRow().singleDataFromFindings).toBe(true);
      });

      // A Phase 1 worker sends structured_connector_data but not this flag.
      it('a worker that does not report it is stored as not capable', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', structuredConnectorData: true });

        expect(savedRow().singleDataFromFindings).toBe(false);
      });

      it('a cloud worker stores it', async () => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-cloud' });

        await service.join({ apiKey: 'cloud-key', singleDataFromFindings: true });

        expect(savedRow().singleDataFromFindings).toBe(true);
      });

      it('a global worker stores it on create and on rejoin', async () => {
        mockJoinKeyService.consume.mockResolvedValue({
          id: 'gk-1',
          scope: WorkerScope.CLOUD,
          createdBy: 'admin-1',
        });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-g' });

        await service.join({ apiKey: 'global-key', singleDataFromFindings: true });
        expect(savedRow().singleDataFromFindings).toBe(true);

        mockJoinKeyService.consume.mockResolvedValue({
          id: 'gk-2',
          scope: WorkerScope.CLOUD,
          createdBy: 'admin-1',
        });
        rejoinAs({
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
          singleDataFromFindings: false,
        });

        await service.join({ apiKey: 'global-key-2', token: 'tok-1', singleDataFromFindings: true });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ singleDataFromFindings: true }),
        );
      });

      it('a token rejoin follows what the build reports now', async () => {
        rejoinAs({ singleDataFromFindings: true });

        await service.join({ apiKey: 'x', token: 'tok-1' });

        expect(updatedFields()).toContainEqual(
          expect.objectContaining({ singleDataFromFindings: false }),
        );
      });
    });

    describe('obscura browser capability', () => {
      const savedRow = () =>
        (mockWorkerInstanceRepository.save as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      const updatedFields = () =>
        (mockWorkerInstanceRepository.update as jest.Mock).mock.calls.map(
          ([, fields]: [unknown, Record<string, unknown>]) => fields,
        );
      const rejoinAs = (worker: Record<string, unknown>) => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-1',
          token: 'tok-1',
          ...worker,
        });
        (mockWorkerInstanceRepository.update as jest.Mock).mockResolvedValue(undefined);
      };

      it('a workspace worker that reports it is stored as capable', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', obscuraBrowser: true });

        expect(savedRow().obscuraBrowser).toBe(true);
      });

      // A worker from before the Obscura browser sends the other flags only.
      it('a worker that does not report it is stored as not capable', async () => {
        mockJoinKeyService.consume.mockResolvedValue({ id: 'jk-1', workspaceId: 'ws-1' });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-1' });

        await service.join({ apiKey: 'join-key-1', singleDataFromFindings: true });

        expect(savedRow().obscuraBrowser).toBe(false);
      });

      it('a cloud worker stores it', async () => {
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-cloud' });

        await service.join({ apiKey: 'cloud-key', obscuraBrowser: true });

        expect(savedRow().obscuraBrowser).toBe(true);
      });

      it('a global worker stores it on create and on rejoin', async () => {
        mockJoinKeyService.consume.mockResolvedValue({
          id: 'gk-1',
          scope: WorkerScope.CLOUD,
          createdBy: 'admin-1',
        });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({ id: 'w-g' });

        await service.join({ apiKey: 'global-key', obscuraBrowser: true });
        expect(savedRow().obscuraBrowser).toBe(true);

        mockJoinKeyService.consume.mockResolvedValue({
          id: 'gk-2',
          scope: WorkerScope.CLOUD,
          createdBy: 'admin-1',
        });
        rejoinAs({
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
          obscuraBrowser: false,
        });

        await service.join({ apiKey: 'global-key-2', token: 'tok-1', obscuraBrowser: true });

        expect(updatedFields()).toContainEqual(expect.objectContaining({ obscuraBrowser: true }));
      });

      it('a token rejoin follows what the build reports now', async () => {
        rejoinAs({ obscuraBrowser: true });

        await service.join({ apiKey: 'x', token: 'tok-1' });

        expect(updatedFields()).toContainEqual(expect.objectContaining({ obscuraBrowser: false }));
      });
    });

    it('rejects a key that is unknown, expired, already used or a legacy DB key', async () => {
      mockJoinKeyService.consume.mockResolvedValue(null);

      await expect(service.join({ apiKey: 'used-key' })).rejects.toThrow(
        'Join key is invalid, expired or already used',
      );
      expect(mockWorkerInstanceRepository.save).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).not.toHaveBeenCalled();
    });

    it('joins cloud workers with OASM_CLOUD_APIKEY without touching join keys', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-cloud',
        workspaceId: null,
      });

      await service.join({ apiKey: 'cloud-key' });

      expect(mockJoinKeyService.consume).not.toHaveBeenCalled();
      const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saved.scope).toBe(WorkerScope.CLOUD);
    });

    it('resumes a known token when its join key is long gone (restart)', async () => {
      mockJoinKeyService.consume.mockResolvedValue(null);
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-existing',
        token: 'tok-existing',
        workspaceId: 'ws-1',
        scope: WorkerScope.WORKSPACE,
        runMode: null,
      });

      await service.join({ apiKey: 'used-key', token: 'tok-existing' });

      expect(mockWorkerInstanceRepository.save).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.rejoined,
        expect.not.objectContaining({ metadata: expect.anything() }),
        expect.anything(),
      );
    });

    it('consumes a live key sent with a token of the same workspace and announces the rejoin with joinKeyId', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-1',
        workspaceId: 'ws-1',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-existing',
        token: 'tok-existing',
        workspaceId: 'ws-1',
        scope: WorkerScope.WORKSPACE,
        runMode: null,
      });

      await service.join({ apiKey: 'fresh-key', token: 'tok-existing' });

      expect(mockJoinKeyService.consume).toHaveBeenCalledWith('fresh-key');
      expect(mockWorkerInstanceRepository.save).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.rejoined,
        expect.objectContaining({
          resourceId: 'w-existing',
          metadata: { joinKeyId: 'jk-1' },
        }),
        expect.anything(),
      );
    });

    it('creates a new worker when the token belongs to another workspace', async () => {
      mockJoinKeyService.consume.mockResolvedValue({
        id: 'jk-2',
        workspaceId: 'ws-2',
        createdBy: 'u-1',
        createdAt: '2026-10-17T00:00:00.000Z',
      });
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
        (opts: { where: Record<string, unknown> }) =>
          opts.where.token
            ? {
                id: 'w-old',
                token: 'tok-old',
                workspaceId: 'ws-1',
                scope: WorkerScope.WORKSPACE,
              }
            : { id: 'w-new', workspaceId: 'ws-2' },
      );

      await service.join({ apiKey: 'fresh-key', token: 'tok-old' });

      const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
        .calls[0][0];
      expect(saved).toMatchObject({ workspace: { id: 'ws-2' } });
      expect(saved.token).not.toBe('tok-old');
      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.joined,
        expect.objectContaining({
          workspaceId: 'ws-2',
          metadata: { joinKeyId: 'jk-2' },
        }),
        expect.anything(),
      );
    });

    describe('global keys', () => {
      const globalKey = {
        id: 'gk-1',
        scope: WorkerScope.CLOUD,
        createdBy: 'admin-1',
        createdAt: '2026-12-08T00:00:00.000Z',
      };
      const publishedPushes = () =>
        (mockRedisService.publish as jest.Mock).mock.calls.map(
          ([channel, message]: [string, string]) => ({
            channel,
            event: JSON.parse(message) as Record<string, unknown>,
          }),
        );

      it('creates a global worker for a global join key and pushes worker.joined with joinKeyId to the key creator', async () => {
        mockJoinKeyService.consume.mockResolvedValue(globalKey);
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-global',
          workspaceId: null,
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
        });

        await service.join({ apiKey: 'global-key-1' });

        const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
          .calls[0][0];
        expect(saved).toMatchObject({
          type: WorkerType.BUILT_IN,
          scope: WorkerScope.CLOUD,
        });
        expect(saved).not.toHaveProperty('workspace');
        expect(publishedPushes()).toEqual([
          {
            channel: USER_EVENT_CHANNEL_PREFIX + 'admin-1',
            event: expect.objectContaining({
              type: EVENT_CATALOG.worker.joined.name,
              resourceType: 'worker',
              resourceId: 'w-global',
              joinKeyId: 'gk-1',
            }),
          },
        ]);
      });

      it('resumes a known global worker token sent with a global key and pushes worker.rejoined with joinKeyId to the key creator', async () => {
        mockJoinKeyService.consume.mockResolvedValue(globalKey);
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-global',
          token: 'tok-global',
          workspaceId: null,
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
          runMode: null,
        });

        await service.join({ apiKey: 'global-key-1', token: 'tok-global' });

        expect(mockJoinKeyService.consume).toHaveBeenCalledWith('global-key-1');
        expect(mockWorkerInstanceRepository.save).not.toHaveBeenCalled();
        expect(publishedPushes()).toEqual([
          {
            channel: USER_EVENT_CHANNEL_PREFIX + 'admin-1',
            event: expect.objectContaining({
              type: EVENT_CATALOG.worker.rejoined.name,
              resourceId: 'w-global',
              joinKeyId: 'gk-1',
            }),
          },
        ]);
      });

      it('creates a new global worker when a workspace worker token is sent with a global key', async () => {
        mockJoinKeyService.consume.mockResolvedValue(globalKey);
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockImplementation(
          (opts: { where: Record<string, unknown> }) =>
            opts.where.token
              ? {
                  id: 'w-ws',
                  token: 'tok-ws',
                  workspaceId: 'ws-1',
                  scope: WorkerScope.WORKSPACE,
                  type: WorkerType.BUILT_IN,
                }
              : { id: 'w-new', workspaceId: null, scope: WorkerScope.CLOUD },
        );

        await service.join({ apiKey: 'global-key-1', token: 'tok-ws' });

        const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
          .calls[0][0];
        expect(saved).toMatchObject({ scope: WorkerScope.CLOUD });
        expect(saved.token).not.toBe('tok-ws');
        expect(publishedPushes()[0].event).toMatchObject({
          type: EVENT_CATALOG.worker.joined.name,
          resourceId: 'w-new',
        });
      });

      it('a workspace key never produces a global worker', async () => {
        mockJoinKeyService.consume.mockResolvedValue({
          id: 'jk-1',
          scope: WorkerScope.WORKSPACE,
          workspaceId: 'ws-1',
          createdBy: 'u-1',
          createdAt: '2026-12-08T00:00:00.000Z',
        });
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-1',
          workspaceId: 'ws-1',
        });

        await service.join({ apiKey: 'join-key-1' });

        const saved = (mockWorkerInstanceRepository.save as jest.Mock).mock
          .calls[0][0];
        expect(saved).toMatchObject({
          scope: WorkerScope.WORKSPACE,
          workspace: { id: 'ws-1' },
        });
        expect(mockRedisService.publish).not.toHaveBeenCalled();
      });

      it('still joins when the creator push fails', async () => {
        mockJoinKeyService.consume.mockResolvedValue(globalKey);
        (mockRedisService.publish as jest.Mock).mockRejectedValue(
          new Error('redis down'),
        );
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-global',
          workspaceId: null,
          scope: WorkerScope.CLOUD,
        });

        await expect(
          service.join({ apiKey: 'global-key-1' }),
        ).resolves.toMatchObject({ id: 'w-global' });
      });

      it('never publishes a global-key join on the event bus', async () => {
        mockJoinKeyService.consume.mockResolvedValue(globalKey);
        (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
          id: 'w-global',
          workspaceId: null,
          scope: WorkerScope.CLOUD,
        });

        await service.join({ apiKey: 'global-key-1' });

        expect(mockEventBridge.publishSafely).not.toHaveBeenCalled();
      });
    });

    it('rejects an unknown token with no live key', async () => {
      mockJoinKeyService.consume.mockResolvedValue(null);
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(
        null,
      );

      await expect(
        service.join({ apiKey: 'used-key', token: 'tok-gone' }),
      ).rejects.toThrow('Join key is invalid, expired or already used');
    });
  });

  describe('worker lifecycle events', () => {
    beforeEach(() => {
      (mockWorkerInstanceRepository as any).manager = {
        query: jest.fn().mockResolvedValue(undefined),
      };
    });

    it('never deletes a worker or publishes worker.timed_out from the sweep', async () => {
      (mockWorkerInstanceRepository.find as jest.Mock).mockResolvedValue([
        {
          id: 'worker-1',
          workspaceId: 'ws-1',
          scope: WorkerScope.WORKSPACE,
        } as WorkerInstance,
        {
          id: 'worker-2',
          workspaceId: null,
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
        },
      ]);

      await service.autoCleanupWorkersAndJobs();

      expect(mockWorkerInstanceRepository.delete).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).not.toHaveBeenCalled();
    });

    it('publishes worker.disconnected when the alive stream drops', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'worker-1',
        workspaceId: 'ws-1',
      });

      await service.workerDisconnected('worker-1');

      // The worker usually keeps running its jobs through a dropped stream
      // (a core-api restart, a network blip); a dead one is swept instead.
      expect((mockJobsRegistryService.repo as any).execute).not.toHaveBeenCalled();
      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.disconnected,
        expect.objectContaining({
          workspaceId: 'ws-1',
          resourceId: 'worker-1',
        }),
        expect.anything(),
      );
    });

    it('does not publish for cloud workers, which have no workspace', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'worker-1',
        workspaceId: null,
      });

      await service.workerDisconnected('worker-1');

      expect(mockEventBridge.publishSafely).not.toHaveBeenCalled();
    });

    it('requeues only the jobs a rejoining worker no longer runs, trusting no malformed id', async () => {
      // Given: a worker reporting two running jobs, one id malformed
      (mockConfigService.get as jest.Mock).mockReturnValue(undefined);
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-existing',
        token: 'tok-existing',
        workspaceId: 'ws-1',
      });
      const running = '6f1c2f3e-8a4b-4c5d-9e6f-7a8b9c0d1e2f';

      // When
      await service.join(
        { apiKey: 'api-key-1', token: 'tok-existing' },
        { runningJobIds: [running, "x' OR 1=1 --"] },
      );

      // Then: one requeue, scoped to the worker, sparing the valid id only
      const repo = mockJobsRegistryService.repo as any;
      expect(repo.execute).toHaveBeenCalledTimes(1);
      expect(repo.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('ANY'),
        { running: [running] },
      );
    });

    it('requeues every in-progress job of a worker that reports none', async () => {
      // Given: an older worker build, which sends no list
      (mockConfigService.get as jest.Mock).mockReturnValue(undefined);
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-existing',
        token: 'tok-existing',
        workspaceId: 'ws-1',
      });

      // When
      await service.join({ apiKey: 'api-key-1', token: 'tok-existing' });

      // Then: the previous behaviour, nothing spared
      const repo = mockJobsRegistryService.repo as any;
      expect(repo.execute).toHaveBeenCalledTimes(1);
      expect(repo.andWhere).not.toHaveBeenCalledWith(
        expect.stringContaining('ANY'),
        expect.anything(),
      );
    });

    it('publishes worker.rejoined on a token rejoin', async () => {
      (mockConfigService.get as jest.Mock).mockReturnValue(undefined);
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-existing',
        token: 'tok-existing',
        workspaceId: 'ws-1',
      });

      await service.join({
        apiKey: 'api-key-1',
        token: 'tok-existing',
      });

      expect(mockEventBridge.publishSafely).toHaveBeenCalledWith(
        EVENT_CATALOG.worker.rejoined,
        expect.objectContaining({
          workspaceId: 'ws-1',
          resourceId: 'w-existing',
        }),
        expect.anything(),
      );
    });
  });

  describe('alive', () => {
    const now = 1_000_000_000;

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(now);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('records the heartbeat once lastSeenAt is older than the write interval', async () => {
      // Given
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-1',
        token: 'tok',
        lastSeenAt: new Date(now - LAST_SEEN_WRITE_INTERVAL_MS),
      });

      // When
      const worker = await service.alive({ token: 'tok' });

      // Then: one read, one write, and the caller sees the new timestamp
      expect(mockWorkerInstanceRepository.findOne).toHaveBeenCalledTimes(1);
      expect(mockWorkerInstanceRepository.update).toHaveBeenCalledWith(
        { id: 'w-1' },
        { lastSeenAt: new Date(now) },
      );
      expect(worker.lastSeenAt).toEqual(new Date(now));
    });

    it('skips the write while lastSeenAt is recent', async () => {
      // Given: the previous heartbeat was written 10 s ago
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue({
        id: 'w-1',
        token: 'tok',
        lastSeenAt: new Date(now - 10_000),
      });

      // When
      const worker = await service.alive({ token: 'tok' });

      // Then
      expect(mockWorkerInstanceRepository.update).not.toHaveBeenCalled();
      expect(worker.id).toBe('w-1');
    });

    it('rejects an unknown token', async () => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.alive({ token: 'nope' })).rejects.toThrow('Invalid token');
      expect(mockWorkerInstanceRepository.update).not.toHaveBeenCalled();
    });

    it('stays well inside the timeout the sweep uses', () => {
      // A connected worker must never look stale to the sweep: one missed
      // heartbeat (10 s) on top of a skipped write still lands under it.
      expect(LAST_SEEN_WRITE_INTERVAL_MS + 10_000).toBeLessThan(WORKER_TIMEOUT);
    });
  });

  describe('getWorkers - runMode filter', () => {
    it('should include runMode in response when present', async () => {
      const workerNode = {
        id: 'w-1',
        runMode: 'node',
        type: 'BUILT_IN',
        scope: 'CLOUD',
      };

      (
        mockWorkerInstanceRepository.createQueryBuilder as jest.Mock
      ).mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[workerNode], 1]),
      });

      (mockJobsRegistryService.repo as any).count = jest
        .fn()
        .mockResolvedValue(0);
      (mockToolsService.getBuiltInTools as jest.Mock).mockResolvedValue({
        data: [],
      });

      const result = await service.getWorkers({
        page: 1,
        limit: 10,
        runMode: 'node',
      } as any);

      expect(result.data).toHaveLength(1);
      expect(result.data[0].runMode).toBe('node');
    });
  });

  describe('getWorkers - built-in tools query hoisting', () => {
    const buildQueryBuilder = (rows: Record<string, unknown>[]) => ({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([rows, rows.length]),
    });

    const runGetWorkers = async (
      rows: Record<string, unknown>[],
      builtInTools: Record<string, unknown>[] = [],
      connectors: Record<string, unknown>[] = [],
    ) => {
      (
        mockWorkerInstanceRepository.createQueryBuilder as jest.Mock
      ).mockReturnValue(buildQueryBuilder(rows));
      (mockJobsRegistryService.repo as any).count = jest
        .fn()
        .mockResolvedValue(0);
      (mockToolsService.getBuiltInTools as jest.Mock).mockResolvedValue({
        data: builtInTools,
      });
      (
        mockConnectorRegistryService.getAllConnectors as jest.Mock
      ).mockReturnValue(connectors);
      return service.getWorkers({ page: 1, limit: 10 } as any);
    };

    it('getWorkers returns toolsCount without the tools array', async () => {
      const result = await runGetWorkers(
        [{ id: 'w-1' }, { id: 'w-2' }, { id: 'w-3' }],
        [{ id: 'bt-1', name: 'host-probe', type: WorkerType.BUILT_IN }],
      );

      expect(mockToolsService.getBuiltInTools).toHaveBeenCalledTimes(1);
      expect(result.data).toHaveLength(3);
      for (const worker of result.data) {
        expect(worker.toolsCount).toBe(1);
        expect(worker).not.toHaveProperty('tools');
      }
    });

    it('getWorkers counts built-ins plus connectors only for node-mode workers', async () => {
      const result = await runGetWorkers(
        [{ id: 'w-node', runMode: 'node' }, { id: 'w-cli' }],
        [
          { id: 'bt-1', name: 'host-probe', type: WorkerType.BUILT_IN },
          { id: 'bt-2', name: 'nuclei', type: WorkerType.BUILT_IN },
        ],
        [
          { slug: 'c-1', name: 'Connector 1', capabilities: [] },
          { slug: 'c-2', name: 'Connector 2', capabilities: [] },
          { slug: 'c-3', name: 'Connector 3', capabilities: [] },
        ],
      );

      expect(result.data).toHaveLength(2);
      expect(result.data[0].toolsCount).toBe(5);
      expect(result.data[1].toolsCount).toBe(2);
      for (const worker of result.data) {
        expect(worker).not.toHaveProperty('tools');
      }
    });
  });

  describe('getWorkerList', () => {
    const createdAt = new Date('2026-10-01T00:00:00Z');
    const lastSeenAt = new Date('2026-10-17T00:00:00Z');

    const mockWorkerQuery = (rows: Record<string, unknown>[]) => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([rows, rows.length]),
      };
      (
        mockWorkerInstanceRepository.createQueryBuilder as jest.Mock
      ).mockReturnValue(qb);
      return qb;
    };

    const mockJobCountQuery = (rows: { workerId: string; count: string }[]) => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue(rows),
      };
      (mockJobsRegistryService.repo as any).createQueryBuilder = jest
        .fn()
        .mockReturnValue(qb);
      return qb;
    };

    it('returns only the list fields, without tools or a tool join', async () => {
      const workerQb = mockWorkerQuery([
        {
          id: 'w-1',
          name: 'node-1',
          os: 'linux',
          lastSeenAt,
          createdAt,
          internalNetworkId: 'net-1',
        },
      ]);
      mockJobCountQuery([{ workerId: 'w-1', count: '2' }]);
      (mockAliveStreamManager.isActive as jest.Mock).mockReturnValue(true);

      const result = await service.getWorkerList({
        page: 1,
        limit: 10,
        scope: 'cloud',
      } as any);

      expect(workerQb.leftJoinAndSelect).not.toHaveBeenCalled();
      expect(mockToolsService.getBuiltInTools).not.toHaveBeenCalled();
      expect(result.total).toBe(1);
      expect(result.data).toEqual([
        {
          id: 'w-1',
          name: 'node-1',
          os: 'linux',
          isOnline: true,
          lastSeenAt,
          createdAt,
          internalNetworkId: 'net-1',
          currentJobsCount: 2,
        },
      ]);
    });

    it('counts active jobs of the whole page in one grouped query', async () => {
      mockWorkerQuery([{ id: 'w-1' }, { id: 'w-2' }]);
      const jobQb = mockJobCountQuery([{ workerId: 'w-2', count: '3' }]);

      const result = await service.getWorkerList({ page: 1, limit: 10 } as any);

      expect(
        (mockJobsRegistryService.repo as any).createQueryBuilder,
      ).toHaveBeenCalledTimes(1);
      expect(jobQb.where).toHaveBeenCalledWith(
        'j.workerId IN (:...workerIds)',
        {
          workerIds: ['w-1', 'w-2'],
        },
      );
      expect(result.data.map((w) => w.currentJobsCount)).toEqual([0, 3]);
    });

    it('skips the job count query for an empty page', async () => {
      mockWorkerQuery([]);
      const jobQb = mockJobCountQuery([]);

      const result = await service.getWorkerList({ page: 1, limit: 10 } as any);

      expect(jobQb.getRawMany).not.toHaveBeenCalled();
      expect(result.data).toEqual([]);
    });
  });

  describe('getWorkerById', () => {
    const workerId = '11111111-1111-4111-8111-111111111111';
    const workspaceId = '22222222-2222-4222-8222-222222222222';

    const builtInToolFixtures = [
      {
        id: 'bt-1',
        name: 'subfinder',
        logoUrl: 'https://example.com/subfinder.png',
        categories: [{ name: 'subdomains', targetTypes: [] }],
        type: WorkerType.BUILT_IN,
      },
      {
        id: 'bt-2',
        name: 'nuclei',
        logoUrl: null,
        categories: [{ name: 'vulnerabilities', targetTypes: [] }],
        type: WorkerType.BUILT_IN,
      },
    ];

    const connectorFixtures = [
      { slug: 'c-1', name: 'Connector 1', logo: true, capabilities: [] },
      { slug: 'c-2', name: 'Connector 2', logo: false, capabilities: [] },
      { slug: 'c-3', name: 'Connector 3', logo: true, capabilities: [] },
    ];

    /** Stands in for the raw-value query builder `getRunningJobsByTool` uses. */
    const buildRunningJobsQuery = (rows: Record<string, unknown>[]) => ({
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    });

    const runGetWorkerById = async (
      worker: Record<string, unknown> | null,
      builtInTools: Record<string, unknown>[] = [],
      connectors: Record<string, unknown>[] = [],
      runningJobRows: Record<string, unknown>[] = [],
      telemetry?: Record<string, unknown> | null,
      canReadGlobal = false,
    ) => {
      (mockWorkerInstanceRepository.findOne as jest.Mock).mockResolvedValue(
        worker,
      );
      (mockJobsRegistryService.repo as any).count = jest
        .fn()
        .mockResolvedValue(0);
      (mockJobsRegistryService.repo as any).createQueryBuilder = jest
        .fn()
        .mockReturnValue(buildRunningJobsQuery(runningJobRows));
      (mockToolsService.getBuiltInTools as jest.Mock).mockResolvedValue({
        data: builtInTools,
      });
      (
        mockConnectorRegistryService.getAllConnectors as jest.Mock
      ).mockReturnValue(connectors);
      if (telemetry !== undefined) {
        (mockWorkerTelemetryService.get as jest.Mock).mockResolvedValue(
          telemetry,
        );
      }
      return service.getWorkerById(workerId, workspaceId, canReadGlobal);
    };

    const containerTelemetry = (tools: string[]) => ({
      schemaVersion: 1,
      workerId,
      instanceId: 'instance-1',
      sequence: '12',
      state: 'READY',
      freshness: 'fresh',
      containers: {
        supported: true,
        total: tools.length,
        active: tools.length,
        idle: 0,
        unhealthy: 0,
        truncated: false,
        items: tools.map((tool, index) => ({
          containerId: `container-${index}`,
          containerName: `oasm-${tool}-${index}`,
          image: `example/${tool}:latest`,
          imageVersion: '1.0.0',
          tool,
          poolKey: `example/${tool}:latest`,
          pooled: true,
          runtimeState: 'RUNNING',
          healthState: 'HEALTHY',
          executionState: 'NONE',
          connectorConnected: true,
          oomKilled: false,
          cpuLimitMillicores: 1000,
          memoryLimitBytes: '1073741824',
          inspectionSucceeded: true,
        })),
      },
    });

    describe('ip address and location', () => {
      const googleGeo = {
        query: '8.8.8.8',
        status: 'success',
        country: 'United States',
        countryCode: 'US',
        regionName: 'California',
        city: 'Mountain View',
        lat: 37.422,
        lon: -122.085,
        timezone: 'America/Los_Angeles',
        isp: 'Google LLC',
      };

      it('returns the public IP with its location', async () => {
        mockGeoIpService.getGeoIp.mockResolvedValue([googleGeo]);

        const result = await runGetWorkerById({
          id: workerId,
          workspaceId,
          ipAddress: '8.8.8.8',
        });

        expect(mockGeoIpService.getGeoIp).toHaveBeenCalledWith(['8.8.8.8']);
        expect(result.ipAddress).toBe('8.8.8.8');
        expect(result.location).toEqual({
          country: 'United States',
          countryCode: 'US',
          region: 'California',
          city: 'Mountain View',
          latitude: 37.422,
          longitude: -122.085,
          timezone: 'America/Los_Angeles',
          isp: 'Google LLC',
        });
      });

      it('unmaps an IPv4-mapped address before showing and locating it', async () => {
        mockGeoIpService.getGeoIp.mockResolvedValue([googleGeo]);

        const result = await runGetWorkerById({
          id: workerId,
          workspaceId,
          ipAddress: '::ffff:8.8.8.8',
        });

        expect(mockGeoIpService.getGeoIp).toHaveBeenCalledWith(['8.8.8.8']);
        expect(result.ipAddress).toBe('8.8.8.8');
      });

      it.each(['127.0.0.1', '192.168.1.10', '172.18.0.5', '::1'])(
        'hides a local IP (%s) and skips the lookup',
        async (ipAddress) => {
          const result = await runGetWorkerById({
            id: workerId,
            workspaceId,
            ipAddress,
          });

          expect(result.ipAddress).toBeUndefined();
          expect(result.location).toBeNull();
          expect(mockGeoIpService.getGeoIp).not.toHaveBeenCalled();
        },
      );

      it('keeps the IP without a location when the lookup fails', async () => {
        mockGeoIpService.getGeoIp.mockRejectedValue(new Error('geo-ip down'));

        const result = await runGetWorkerById({
          id: workerId,
          workspaceId,
          ipAddress: '8.8.8.8',
        });

        expect(result.ipAddress).toBe('8.8.8.8');
        expect(result.location).toBeNull();
      });

      it('returns no location when the IP is unknown to the database', async () => {
        mockGeoIpService.getGeoIp.mockResolvedValue([
          { error: 'IP not found' },
        ]);

        const result = await runGetWorkerById({
          id: workerId,
          workspaceId,
          ipAddress: '8.8.8.8',
        });

        expect(result.ipAddress).toBe('8.8.8.8');
        expect(result.location).toBeNull();
      });
    });

    it('returns built-in tools only for a cli worker and keeps toolsCount in sync', async () => {
      const result = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'cli', name: 'cli-1' },
        builtInToolFixtures,
        connectorFixtures,
      );

      expect(result.tools).toHaveLength(2);
      expect(result.toolsCount).toBe(result.tools.length);
      expect(result.tools).toEqual([
        {
          id: 'bt-1',
          name: 'subfinder',
          logoUrl: 'https://example.com/subfinder.png',
          categories: ['subdomains'],
          type: 'builtin',
          currentJobs: [],
        },
        {
          id: 'bt-2',
          name: 'nuclei',
          logoUrl: null,
          categories: ['vulnerabilities'],
          type: 'builtin',
          currentJobs: [],
        },
      ]);
      expect(result.runMode).toBe('cli');
    });

    it('appends connectors for a node worker and exposes the slug as both id and name', async () => {
      const result = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'node' },
        builtInToolFixtures,
        connectorFixtures,
        [],
        containerTelemetry(['c-1', 'c-2']),
      );

      expect(result.tools).toHaveLength(4);
      expect(result.toolsCount).toBe(4);
      expect(result.toolsCount).toBe(result.tools.length);

      const connectors = result.tools.filter(
        (tool) => tool.type === 'connector',
      );
      expect(connectors).toEqual([
        {
          id: 'c-1',
          name: 'c-1',
          logoUrl: '/connectors/c-1.png',
          type: 'connector',
          currentJobs: [],
        },
        {
          id: 'c-2',
          name: 'c-2',
          logoUrl: undefined,
          type: 'connector',
          currentJobs: [],
        },
      ]);
    });

    it('excludes a connector with a running job but no container', async () => {
      const result = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'node' },
        builtInToolFixtures,
        connectorFixtures,
        [{ tool: 'c-1', target: 'example.com', service: null }],
        containerTelemetry(['c-2']),
      );

      expect(result.tools.filter((tool) => tool.type === 'connector')).toEqual([
        expect.objectContaining({ name: 'c-2', currentJobs: [] }),
      ]);
      expect(result.tools.find((tool) => tool.name === 'c-1')).toBeUndefined();
    });

    it('keeps a connector with a container even when it has no running job', async () => {
      const result = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'node' },
        builtInToolFixtures,
        connectorFixtures,
        [],
        containerTelemetry(['c-3']),
      );

      expect(result.tools.filter((tool) => tool.type === 'connector')).toEqual([
        expect.objectContaining({ name: 'c-3', currentJobs: [] }),
      ]);
    });

    it('groups the worker running jobs under the tool that executes them', async () => {
      const result = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'node' },
        builtInToolFixtures,
        connectorFixtures,
        [
          // Connector job: `Tool.name` is the connector slug. These are the raw
          // columns the query projects.
          { tool: 'c-1', target: 'example.com', service: null },
          // Built-in job with a concrete service.
          {
            tool: 'nuclei',
            target: 'api.example.com',
            service: 'https://api.example.com:8443',
          },
          // Asset-service-only job: no asset row, the service carries the label.
          { tool: 'c-2', target: null, service: '10.0.0.5:9200' },
          // Job whose tool relation was dropped — skipped, never crashed on.
          { tool: null, target: null, service: null },
        ],
        containerTelemetry(['c-1', 'c-2']),
      );

      const byName = new Map(result.tools.map((tool) => [tool.name, tool]));
      expect(byName.get('c-1')?.currentJobs).toEqual([
        { target: 'example.com', service: undefined },
      ]);
      expect(byName.get('nuclei')?.currentJobs).toEqual([
        { target: 'api.example.com', service: 'https://api.example.com:8443' },
      ]);
      expect(byName.get('c-2')?.currentJobs).toEqual([
        { target: '10.0.0.5:9200', service: '10.0.0.5:9200' },
      ]);
      expect(byName.get('subfinder')?.currentJobs).toEqual([]);
    });

    it('throws NotFoundException when the worker does not exist', async () => {
      await expect(
        runGetWorkerById(null, builtInToolFixtures, connectorFixtures),
      ).rejects.toThrow(NotFoundError);
    });

    it('throws NotFoundException when the worker belongs to another workspace', async () => {
      await expect(
        runGetWorkerById(
          {
            id: workerId,
            workspaceId: '33333333-3333-4333-8333-333333333333',
            runMode: 'cli',
          },
          builtInToolFixtures,
        ),
      ).rejects.toThrow(NotFoundError);
    });

    const cloudWorker = {
      id: workerId,
      workspaceId: null,
      scope: WorkerScope.CLOUD,
      runMode: 'cli',
    };

    it('returns a cloud worker to a caller allowed to read global workers', async () => {
      const result = await runGetWorkerById(
        cloudWorker,
        builtInToolFixtures,
        [],
        [],
        undefined,
        true,
      );

      expect(result.id).toBe(workerId);
    });

    it('hides a cloud worker, and the jobs of other workspaces on it, from other callers', async () => {
      await expect(
        runGetWorkerById(cloudWorker, builtInToolFixtures),
      ).rejects.toThrow(NotFoundError);
      expect(
        (mockJobsRegistryService.repo as any).createQueryBuilder,
      ).not.toHaveBeenCalled();
    });

    it('includes the Redis telemetry snapshot without persisting it on the entity', async () => {
      const telemetry = {
        schemaVersion: 1,
        workerId,
        instanceId: 'instance-1',
        sequence: '12',
        state: 'READY',
        freshness: 'fresh',
      };
      (mockWorkerTelemetryService.get as jest.Mock).mockResolvedValue(
        telemetry,
      );

      const result = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'cli' },
        builtInToolFixtures,
      );

      expect(result.telemetry).toEqual(telemetry);
      expect(mockWorkerTelemetryService.get).toHaveBeenCalledWith(workerId);
    });

    it('never exposes the worker token', async () => {
      const result = await runGetWorkerById(
        {
          id: workerId,
          workspaceId,
          runMode: 'cli',
          token: 'super-secret-token',
        },
        builtInToolFixtures,
      );

      expect(result).not.toHaveProperty('token');
      expect(JSON.stringify(result)).not.toContain('super-secret-token');
    });

    it('exposes the bound tool as an id/name pair and null when absent', async () => {
      const withTool = await runGetWorkerById(
        {
          id: workerId,
          workspaceId,
          runMode: 'cli',
          tool: { id: 'tool-1', name: 'nuclei', token: 'nope' },
        },
        builtInToolFixtures,
      );
      expect(withTool.tool).toEqual({ id: 'tool-1', name: 'nuclei' });

      const withoutTool = await runGetWorkerById(
        { id: workerId, workspaceId, runMode: 'cli', tool: null },
        builtInToolFixtures,
      );
      expect(withoutTool.tool).toBeNull();
    });
  });

  describe('isAgentWorkerForWorkspace', () => {
    it('accepts a worker of the same workspace or a global agent worker', async () => {
      (mockWorkerInstanceRepository.exists as jest.Mock).mockResolvedValue(
        true,
      );

      await expect(
        service.isAgentWorkerForWorkspace('w1', 'ws-1'),
      ).resolves.toBe(true);
      expect(mockWorkerInstanceRepository.exists).toHaveBeenCalledWith({
        where: [
          { id: 'w1', workspaceId: 'ws-1', scope: WorkerScope.WORKSPACE },
          {
            id: 'w1',
            scope: WorkerScope.CLOUD,
            type: WorkerType.BUILT_IN,
            enabledAgentMode: true,
          },
        ],
      });
    });
  });

  describe('supportsObscuraBrowser', () => {
    it('reads the capability from the database', async () => {
      (mockWorkerInstanceRepository.exists as jest.Mock).mockResolvedValue(
        false,
      );

      await expect(service.supportsObscuraBrowser('w1')).resolves.toBe(false);
      expect(mockWorkerInstanceRepository.exists).toHaveBeenCalledWith({
        where: { id: 'w1', obscuraBrowser: true },
      });
    });
  });

  describe('setAgentMode', () => {
    it('writes the agent mode flag of the worker', async () => {
      await service.setAgentMode('w1', false);
      expect(mockWorkerInstanceRepository.update).toHaveBeenCalledWith('w1', {
        enabledAgentMode: false,
      });

      await service.enableAgentMode('w2');
      expect(mockWorkerInstanceRepository.update).toHaveBeenCalledWith('w2', {
        enabledAgentMode: true,
      });
    });
  });

  describe('handleRemoteExecuteResult', () => {
    const published = () =>
      JSON.parse(
        (mockRedisService.publish as jest.Mock).mock.calls[0][1] as string,
      ) as { type: unknown; data: string };

    it('publishes output as text', async () => {
      await service.handleRemoteExecuteResult({
        id: 'c1',
        sessionId: 's1',
        type: 'REMOTE_EXECUTE_RESULT_STDOUT' as never,
        data: Buffer.from('héllo\n'),
        exitCode: 0,
      });
      expect(mockRedisService.publish).toHaveBeenCalledWith(
        'remote-execute:results:s1',
        expect.any(String),
      );
      expect(published().data).toBe('héllo\n');
    });

    it('publishes a screenshot as base64, which survives JSON', async () => {
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x80, 0xfe]);
      await service.handleRemoteExecuteResult({
        id: 'c1',
        sessionId: 's1',
        type: 'REMOTE_EXECUTE_RESULT_IMAGE' as never,
        data: jpeg,
        exitCode: 0,
      });
      expect(Buffer.from(published().data, 'base64')).toEqual(jpeg);
    });
  });

  describe('getWorkers - agentWorkspaceId filter', () => {
    it("limits to the workspace's own workers and global (cloud + built-in) ones", async () => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      };
      (
        mockWorkerInstanceRepository.createQueryBuilder as jest.Mock
      ).mockReturnValue(qb);
      (mockToolsService.getBuiltInTools as jest.Mock).mockResolvedValue({
        data: [],
      });

      await service.getWorkers(
        { page: 1, limit: 10, enabledAgentMode: true } as any,
        { agentWorkspaceId: 'ws-1' },
      );

      const call = (qb.andWhere.mock.calls as [string, unknown][]).find(
        ([sql]) => sql.includes(':agentWorkspaceId'),
      );
      expect(call).toBeDefined();
      const [sql, params] = call!;
      expect(sql).toContain(
        '(w."scope" = :agentCloudScope AND w."type" = :agentGlobalType)',
      );
      expect(params).toEqual({
        agentWorkspaceScope: WorkerScope.WORKSPACE,
        agentWorkspaceId: 'ws-1',
        agentCloudScope: WorkerScope.CLOUD,
        agentGlobalType: WorkerType.BUILT_IN,
      });
    });
  });
});
