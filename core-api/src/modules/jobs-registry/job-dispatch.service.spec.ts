import { WorkerScope, WorkerType } from '@/common/enums/enum';
import type { DataSource } from 'typeorm';
import type { ConnectorRegistryService } from '../connectors/connector-registry.service';
import type { StorageService } from '../storage/storage.service';
import { WorkerInstance } from '../workers/entities/worker.entity';
import { JobDispatchService } from './job-dispatch.service';
import type { JobsRegistryService } from './jobs-registry.service';
import type { Tool } from '../tools/entities/tools.entity';

// No tool is built in; tests that need one swap the module's list.
let mockBuiltInTools: Tool[] = [];
jest.mock('../tools/tools-provider/built-in-tools', () => ({
  get builtInTools() {
    return mockBuiltInTools;
  },
}));
afterEach(() => {
  mockBuiltInTools = [];
});

describe('JobDispatchService', () => {
  let service: JobDispatchService;

  const mockDataSource = {
    createQueryRunner: jest.fn(),
    getRepository: jest.fn(),
  };

  const mockStorageService = {
    upload: jest.fn(),
  };

  const mockConnectorRegistryService = {
    getConnector: jest.fn(),
    getAllConnectors: jest.fn().mockReturnValue([]),
  };

  let mockJobsRegistry: { handleJobError: jest.Mock };

  beforeEach(() => {
    mockJobsRegistry = { handleJobError: jest.fn().mockResolvedValue(undefined) };
    service = new JobDispatchService(
      mockDataSource as unknown as DataSource,
      mockConnectorRegistryService as unknown as ConnectorRegistryService,
      mockStorageService as unknown as StorageService,
      mockJobsRegistry as unknown as JobsRegistryService,
    );
  });

  describe('getNextJobs — batched claim', () => {
    const buildWorker = (
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      id: 'worker-uuid',
      type: WorkerType.BUILT_IN,
      scope: WorkerScope.CLOUD,
      runMode: 'node',
      internalNetworkId: null,
      workspace: { id: 'workspace-uuid' },
      tool: null,
      ...overrides,
    });

    const buildQueryRunner = (jobs: unknown[]) => {
      const qb = {
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        setLock: jest.fn().mockReturnThis(),
        setOnLocked: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(jobs),
      };

      const queryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        manager: {
          createQueryBuilder: jest.fn().mockReturnValue(qb),
          update: jest.fn().mockResolvedValue({ affected: jobs.length }),
        },
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
      };

      return { qb, queryRunner };
    };

    const givenWorkerAndQueue = (worker: unknown, jobs: unknown[]) => {
      const { qb, queryRunner } = buildQueryRunner(jobs);
      mockDataSource.getRepository.mockReturnValue({
        findOne: jest.fn().mockResolvedValue(worker),
      } as any);
      mockDataSource.createQueryRunner.mockReturnValue(queryRunner as any);
      return { qb, queryRunner };
    };

    beforeEach(() => {
      // A node worker claims only when some tool is claimable.
      mockConnectorRegistryService.getAllConnectors.mockReturnValue([{ slug: 'nuclei' }]);
    });

    it('claims up to `limit` jobs in one query and one update', async () => {
      // Given: three pending jobs and a worker with three free slots
      const jobs = [
        { id: 'job-1', asset: { id: 'a1', value: 'x' } },
        { id: 'job-2', asset: { id: 'a2', value: 'y' } },
        { id: 'job-3', asset: { id: 'a3', value: 'z' } },
      ];
      const { qb, queryRunner } = givenWorkerAndQueue(buildWorker(), jobs);

      // When
      const result = await service.getNextJobs('worker-uuid', 3);

      // Then: a single claim replaces three per-slot claims
      expect(result).toHaveLength(3);
      expect(mockDataSource.getRepository).toHaveBeenCalledWith(WorkerInstance);
      expect(qb.limit).toHaveBeenCalledWith(3);
      expect(queryRunner.manager.update).toHaveBeenCalledTimes(1);
      expect(queryRunner.commitTransaction).toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
    });

    it('leaves out the tools the worker cannot start', async () => {
      const { qb } = givenWorkerAndQueue(buildWorker(), []);

      await service.getNextJobs('worker-uuid', 5, { skipTools: ['nikto'] });
      expect(qb.andWhere).toHaveBeenCalledWith(
        'tool.name NOT IN (:...skipTools)',
        { skipTools: ['nikto'] },
      );

      qb.andWhere.mockClear();
      await service.getNextJobs('worker-uuid', 5, { skipTools: [] });
      expect(qb.andWhere).not.toHaveBeenCalledWith(
        'tool.name NOT IN (:...skipTools)',
        expect.anything(),
      );
    });

    it('bounds the tool names a worker may leave out', async () => {
      const { qb } = givenWorkerAndQueue(buildWorker(), []);

      await service.getNextJobs('worker-uuid', 5, {
        skipTools: ['nikto', 'nikto', ...Array.from({ length: 70_000 }, (_, i) => `t${i}`)],
      });

      const call = qb.andWhere.mock.calls.find(
        ([sql]: [unknown]) => sql === 'tool.name NOT IN (:...skipTools)',
      ) as [string, { skipTools: string[] }];
      expect(call[1].skipTools).toHaveLength(256);
      expect(call[1].skipTools.slice(0, 2)).toEqual(['nikto', 't0']);
    });

    it('skips rows another claim has locked instead of waiting on them', async () => {
      // Given
      const { qb } = givenWorkerAndQueue(buildWorker(), []);

      // When
      await service.getNextJobs('worker-uuid', 5);

      // Then: FOR UPDATE OF jobs SKIP LOCKED
      expect(qb.setLock).toHaveBeenCalledWith('pessimistic_write', undefined, [
        'jobs',
      ]);
      expect(qb.setOnLocked).toHaveBeenCalledWith('skip_locked');
    });

    it('caps the claim so a worker cannot drain the whole queue', async () => {
      // Given: a worker asking for far more than the server-side ceiling
      const { qb } = givenWorkerAndQueue(buildWorker(), []);

      // When
      await service.getNextJobs('worker-uuid', 100000);

      // Then
      expect(qb.limit).toHaveBeenCalledWith(100);
    });

    it('returns an empty list and rolls back when nothing is claimable', async () => {
      // Given: an idle queue
      const { queryRunner } = givenWorkerAndQueue(buildWorker(), []);

      // When
      const result = await service.getNextJobs('worker-uuid', 5);

      // Then: no work is claimed and nothing is written
      expect(result).toEqual([]);
      expect(queryRunner.manager.update).not.toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it('enforces job eligibility in SQL instead of dropping the whole claim', async () => {
      // Given: a node worker that is allowed to run connectors
      mockConnectorRegistryService.getAllConnectors.mockReturnValue([
        { slug: 'nuclei' },
      ]);
      const { qb } = givenWorkerAndQueue(buildWorker(), []);

      // When
      await service.getNextJobs('worker-uuid', 2);

      // Then: "has a command or belongs to a connector" is a WHERE clause, so a
      // command-less non-connector job at the head of the queue can no longer
      // starve the rest of the batch (the previous post-query filter did).
      const predicates = qb.andWhere.mock.calls.map((call) => String(call[0]));
      expect(
        predicates.some((sql) => sql.includes('jobs.command IS NOT NULL')),
      ).toBe(true);
      expect(predicates.some((sql) => sql.includes('connectorSlugs'))).toBe(
        true,
      );
    });

    // No tool is built in, and a CLI worker has no Docker for connectors.
    it('claims nothing for a cli-mode worker without opening a transaction', async () => {
      givenWorkerAndQueue(buildWorker({ runMode: 'cli' }), []);
      mockDataSource.createQueryRunner.mockClear();

      const result = await service.getNextJobs('worker-uuid', 2);

      expect(result).toEqual([]);
      expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
    });

    // A node worker whose connector registry is empty (unreadable manifest)
    // has nothing to claim either; `IN ()` is invalid SQL.
    it('claims nothing for a node-mode worker when no tool is claimable', async () => {
      mockConnectorRegistryService.getAllConnectors.mockReturnValue([]);
      givenWorkerAndQueue(buildWorker({ runMode: 'node' }), []);
      mockDataSource.createQueryRunner.mockClear();

      const result = await service.getNextJobs('worker-uuid', 2);

      expect(result).toEqual([]);
      expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
    });

    it('does not require the connector clause on a cli-mode worker', async () => {
      // Given: a CLI worker that has no Docker and therefore no connector tools,
      // and a (test-only) built-in tool it can run
      mockBuiltInTools = [{ name: 'host-probe', command: 'host-probe {{value}}' } as Tool];
      const { qb } = givenWorkerAndQueue(buildWorker({ runMode: 'cli' }), []);

      // When
      await service.getNextJobs('worker-uuid', 2);

      // Then: only the command check applies
      const predicates = qb.andWhere.mock.calls.map((call) => String(call[0]));
      expect(
        predicates.some((sql) => sql.includes('jobs.command IS NOT NULL')),
      ).toBe(true);
      expect(predicates.some((sql) => sql.includes('connectorSlugs'))).toBe(
        false,
      );
    });

    describe('structured connector data', () => {
      const structuredPredicates = (qb: { andWhere: jest.Mock }): unknown[][] =>
        (qb.andWhere.mock.calls as unknown[][]).filter(([sql]) =>
          String(sql).includes('structuredCategories'),
        );

      beforeEach(() => {
        mockConnectorRegistryService.getAllConnectors.mockReturnValue([
          { slug: 'subfinder' },
          { slug: 'nuclei' },
        ]);
      });

      // An older worker would send their results in the old format, which
      // core rejects; such jobs wait for an upgraded worker instead.
      it('keeps subdomains and http_probe connector jobs from a worker without it', async () => {
        const { qb } = givenWorkerAndQueue(buildWorker({ structuredConnectorData: false }), []);

        await service.getNextJobs('worker-uuid', 2);

        const [[sql, params]] = structuredPredicates(qb) as [[string, Record<string, unknown>]];
        expect(sql).toContain('NOT');
        expect(sql).toContain('tool.name IN (:...connectorSlugs)');
        expect(sql).toContain('jobs.category IN (:...structuredCategories)');
        expect(params).toEqual({ structuredCategories: ['subdomains', 'http_probe'] });
      });

      it('adds no restriction for a worker that has it', async () => {
        const { qb } = givenWorkerAndQueue(buildWorker({ structuredConnectorData: true }), []);

        await service.getNextJobs('worker-uuid', 2);

        expect(structuredPredicates(qb)).toHaveLength(0);
      });

      it('applies on the HTTP claim too', async () => {
        const { qb } = givenWorkerAndQueue(buildWorker({ structuredConnectorData: false }), []);

        await service.getNextJobs('worker-uuid', 2, { allowUpstream: false });

        expect(structuredPredicates(qb)).toHaveLength(1);
      });
    });

    describe('single data from findings', () => {
      const findingsPredicates = (qb: { andWhere: jest.Mock }): unknown[][] =>
        (qb.andWhere.mock.calls as unknown[][]).filter(([sql]) =>
          String(sql).includes('singleDataFromFindingsCategories'),
        );

      beforeEach(() => {
        mockConnectorRegistryService.getAllConnectors.mockReturnValue([
          { slug: 'screenshot' },
          { slug: 'nuclei' },
        ]);
      });

      // The screenshot connector sends its image in a finding; an older worker
      // reads only Result.data and would complete the job without one.
      it('keeps screenshot connector jobs from a worker without it', async () => {
        const { qb } = givenWorkerAndQueue(
          buildWorker({ structuredConnectorData: true, singleDataFromFindings: false }),
          [],
        );

        await service.getNextJobs('worker-uuid', 2);

        const [[sql, params]] = findingsPredicates(qb) as [[string, Record<string, unknown>]];
        expect(sql).toBe(
          'NOT (tool.name IN (:...connectorSlugs) AND jobs.category IN (:...singleDataFromFindingsCategories))',
        );
        expect(params).toEqual({ singleDataFromFindingsCategories: ['screenshot'] });
      });

      it('adds no restriction for a worker that has it', async () => {
        const { qb } = givenWorkerAndQueue(
          buildWorker({ structuredConnectorData: true, singleDataFromFindings: true }),
          [],
        );

        await service.getNextJobs('worker-uuid', 2);

        expect(findingsPredicates(qb)).toHaveLength(0);
      });

      it('applies on the HTTP claim too', async () => {
        const { qb } = givenWorkerAndQueue(
          buildWorker({ structuredConnectorData: true, singleDataFromFindings: false }),
          [],
        );

        await service.getNextJobs('worker-uuid', 2, { allowUpstream: false });

        expect(findingsPredicates(qb)).toHaveLength(1);
      });
    });

    it('never claims a job of a banned workspace', async () => {
      // Given: any worker
      const { qb } = givenWorkerAndQueue(buildWorker(), []);

      // When
      await service.getNextJobs('worker-uuid', 2);

      // Then: the job's workspace is joined and a live ban filters it out in
      // the claim itself, so workers never receive it
      expect(qb.leftJoin).toHaveBeenCalledWith(
        'target.workspace',
        'jobWorkspace',
      );
      const predicates = qb.andWhere.mock.calls.map((call) => String(call[0]));
      expect(
        predicates.some(
          (sql) =>
            sql.includes('jobWorkspace.banned') &&
            sql.includes('jobWorkspace.banExpires'),
        ),
      ).toBe(true);
    });

    describe('upstream proxies', () => {
      const proxyPredicates = (qb: { andWhere: jest.Mock }): unknown[][] =>
        (qb.andWhere.mock.calls as unknown[][]).filter(([sql]) =>
          String(sql).includes('workspace_proxies'),
        );
      const capable = {
        upstreamProxyCapable: true,
        encryptionPublicKey: 'key',
      };

      it('excludes proxy workspaces for incapable workers', async () => {
        // Given: an incapable worker and one direct-egress connector
        mockConnectorRegistryService.getAllConnectors.mockReturnValue([
          { slug: 'nuclei' },
          { slug: 'nmap', egress: 'direct' },
        ]);
        const { qb } = givenWorkerAndQueue(
          buildWorker({ upstreamProxyCapable: false, encryptionPublicKey: 'key' }),
          [],
        );

        // When
        await service.getNextJobs('worker-uuid', 2);

        // Then: supported jobs of a proxy workspace stay out of the claim;
        // unsupported ones remain claimable so dispatch fails them promptly
        const [call] = proxyPredicates(qb);
        expect(proxyPredicates(qb)).toHaveLength(1);
        const [sql, params] = call as [string, Record<string, unknown>];
        expect(sql).toContain('NOT EXISTS');
        expect(sql).toContain('wp.enabled = true');
        expect(sql).toContain('jobs.command IS NOT NULL');
        expect(sql).toContain('tool.name IN (:...directSlugs)');
        expect(params).toEqual({ directSlugs: ['nmap'] });
      });

      it('omits the direct-slug clause when no connector is direct', async () => {
        mockConnectorRegistryService.getAllConnectors.mockReturnValue([
          { slug: 'nuclei' },
        ]);
        const { qb } = givenWorkerAndQueue(buildWorker(), []);

        await service.getNextJobs('worker-uuid', 2);

        const [[sql]] = proxyPredicates(qb) as [[string]];
        expect(sql).toContain('jobs.command IS NOT NULL');
        expect(sql).not.toContain('directSlugs');
      });

      it('provider worker claims proxy-workspace jobs so dispatch can fail them', async () => {
        // Given: a provider worker (canRouteUpstream is always false for it)
        const provider = buildWorker({
          ...capable,
          type: WorkerType.PROVIDER,
          tool: { id: 'tool-1', name: 'nessus' },
        });
        const { qb } = givenWorkerAndQueue(provider, []);

        // When: the gRPC claim
        await service.getNextJobs('worker-uuid', 2);

        // Then: no exclusion, so mapJobToGrpcJob fails them with a reason
        // instead of leaving them pending forever
        expect(proxyPredicates(qb)).toHaveLength(0);
      });

      it('still excludes proxy workspaces from a provider worker over HTTP', async () => {
        const { qb } = givenWorkerAndQueue(
          buildWorker({
            ...capable,
            type: WorkerType.PROVIDER,
            tool: { id: 'tool-1', name: 'nessus' },
          }),
          [],
        );

        await service.getNextJobs('worker-uuid', 2, { allowUpstream: false });

        const [[sql]] = proxyPredicates(qb) as [[string]];
        expect(sql).toContain('NOT EXISTS');
        expect(sql).not.toContain('command');
      });

      it('built-in job claimed by a BUILT_IN worker carries workspaceId', async () => {
        givenWorkerAndQueue(buildWorker(), [
          {
            id: 'job-1',
            command: 'subfinder -d {{value}}',
            asset: { id: 'a1', value: 'x', target: { workspaceId: 'ws-7' } },
            tool: { id: 'tool-sub', name: 'subfinder' },
          },
        ]);

        const [job] = await service.getNextJobs('worker-uuid', 1);

        expect(job.workspaceId).toBe('ws-7');
      });

      it('adds no proxy predicate for a capable cloud worker', async () => {
        const { qb } = givenWorkerAndQueue(buildWorker(capable), []);

        await service.getNextJobs('worker-uuid', 2);

        expect(proxyPredicates(qb)).toHaveLength(0);
      });

      it('excludes every job of a proxy workspace when upstream is not allowed', async () => {
        // Given: a capable worker claiming over the HTTP route
        mockConnectorRegistryService.getAllConnectors.mockReturnValue([
          { slug: 'nmap', egress: 'direct' },
        ]);
        const { qb } = givenWorkerAndQueue(buildWorker(capable), []);

        // When
        await service.getNextJobs('worker-uuid', 2, { allowUpstream: false });

        // Then: the NOT EXISTS predicate alone, no unsupported escape hatch
        const [[sql]] = proxyPredicates(qb) as [[string]];
        expect(sql).toContain('NOT EXISTS');
        expect(sql).not.toContain('command');
        expect(sql).not.toContain('directSlugs');
      });

      // A job created when httpx was a built-in has no inputs; probing the
      // bare host would scan 80/443 and file the result on the 8080 service.
      it('gives a pre-upgrade service job its service as the connector target', async () => {
        mockConnectorRegistryService.getAllConnectors.mockReturnValue([{ slug: 'httpx' }]);
        givenWorkerAndQueue(buildWorker(), [
          {
            id: 'job-1',
            command: null,
            inputs: null,
            asset: { id: 'a1', value: 'example.com', target: { workspaceId: 'ws-7' } },
            assetService: { id: 's1', value: 'example.com:8080' },
            tool: { id: 'tool-httpx', name: 'httpx' },
          },
        ]);

        const [job] = await service.getNextJobs('worker-uuid', 1);

        expect(job.inputs).toEqual({ target: 'example.com:8080' });
      });

      it('keeps the planned inputs of a service job', async () => {
        givenWorkerAndQueue(buildWorker(), [
          {
            id: 'job-1',
            inputs: { target: 'https://example.com:8443' },
            asset: { id: 'a1', value: 'example.com', target: { workspaceId: 'ws-7' } },
            assetService: { id: 's1', value: 'example.com:8443' },
            tool: { id: 'tool-httpx', name: 'httpx' },
          },
        ]);

        const [job] = await service.getNextJobs('worker-uuid', 1);

        expect(job.inputs).toEqual({ target: 'https://example.com:8443' });
      });

      it('carries the run number the claim took (#1015)', async () => {
        // A re-run keeps the job id: the worker needs the run to ignore a
        // cancel of an earlier one.
        givenWorkerAndQueue(buildWorker(), [
          { id: 'job-1', retryCount: 2, asset: { id: 'a1', value: 'x' } },
        ]);

        const [job] = await service.getNextJobs('worker-uuid', 1);

        expect(job.runGeneration).toBe(2);
      });

      it('carries the run id so a denied job can advance its run', async () => {
        const { qb } = givenWorkerAndQueue(buildWorker(), [
          { id: 'job-1', asset: { id: 'a1', value: 'x' }, jobHistory: { id: 'run-1' } },
        ]);

        const [job] = await service.getNextJobs('worker-uuid', 1);

        expect(qb.leftJoin).toHaveBeenCalledWith('jobs.jobHistory', 'jobHistory');
        expect(job.jobHistoryId).toBe('run-1');
      });
    });

    it('getNextJob delegates to the batched claim', async () => {
      // Given: one claimable job
      const { qb } = givenWorkerAndQueue(buildWorker(), [
        { id: 'job-1', asset: { id: 'a1', value: 'x' } },
      ]);

      // When
      const job = await service.getNextJob('worker-uuid');

      // Then
      expect(job?.id).toBe('job-1');
      expect(qb.limit).toHaveBeenCalledWith(1);
    });

    it('getNextJob returns null when the claim is empty', async () => {
      givenWorkerAndQueue(buildWorker(), []);

      await expect(service.getNextJob('worker-uuid')).resolves.toBeNull();
    });

    it('does not roll back a committed claim when attaching templates fails', async () => {
      const { queryRunner } = givenWorkerAndQueue(buildWorker(), [
        { id: 'job-1', asset: { id: 'a1', value: 'x' } },
      ]);
      (queryRunner as any).isTransactionActive = true;
      queryRunner.commitTransaction.mockImplementation(() => {
        (queryRunner as any).isTransactionActive = false;
      });
      jest
        .spyOn(service as any, 'attachCustomTemplates')
        .mockRejectedValue(new Error('boom'));

      await expect(service.getNextJobs('worker-uuid', 1)).resolves.toEqual([]);

      expect(queryRunner.commitTransaction).toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
    });

    it('rolls back and returns [] when the claim fails before commit', async () => {
      const { queryRunner } = givenWorkerAndQueue(buildWorker(), [
        { id: 'job-1', asset: { id: 'a1', value: 'x' } },
      ]);
      (queryRunner as any).isTransactionActive = true;
      queryRunner.manager.update.mockRejectedValue(new Error('update failed'));

      await expect(service.getNextJobs('worker-uuid', 1)).resolves.toEqual([]);

      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    describe('custom templates', () => {
      const templateJob = (id: string) => ({
        id,
        retryCount: 0,
        tool: { id: 'tool-1', name: 'nuclei' },
        asset: { id: `a-${id}`, value: 'x', target: { workspaceId: 'ws-1' } },
        config: { rateLimit: 10, customTemplateIds: ['t1', 't2'] },
      });

      const givenTemplates = (rows: unknown[]) => {
        const artifactRepo = { find: jest.fn().mockResolvedValue(rows) };
        mockDataSource.getRepository.mockImplementation((entity: unknown) =>
          entity === WorkerInstance
            ? { findOne: jest.fn().mockResolvedValue(buildWorker()) }
            : artifactRepo,
        );
        return artifactRepo;
      };

      beforeEach(() => {
        (mockStorageService as Record<string, jest.Mock>).getPresignedDownloadUrl =
          jest.fn(({ key }: { key: string }) =>
            Promise.resolve({ url: `http://rustfs:9000/${key}?sig`, expiresIn: 3600 }),
          );
      });

      it('swaps template ids for presigned urls, signing each run once', async () => {
        givenWorkerAndQueue(buildWorker(), [templateJob('j1'), templateJob('j2')]);
        const artifactRepo = givenTemplates([
          { id: 't2', bucket: 'artifacts', objectKey: 'k2', updatedAt: new Date(7) },
          { id: 't1', bucket: 'artifacts', objectKey: 'k1', updatedAt: new Date(5) },
        ]);

        const result = await service.getNextJobs('worker-uuid', 2);

        expect(result).toHaveLength(2);
        expect(result[0].config).toEqual({
          rateLimit: 10,
          customTemplates: [
            { url: 'http://rustfs:9000/k1?sig', cacheKey: 't1-5' },
            { url: 'http://rustfs:9000/k2?sig', cacheKey: 't2-7' },
          ],
        });
        expect(artifactRepo.find).toHaveBeenCalledTimes(1);
        expect(artifactRepo.find).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ workspaceId: 'ws-1' }),
          }),
        );
        expect(
          (mockStorageService as Record<string, jest.Mock>).getPresignedDownloadUrl,
        ).toHaveBeenCalledWith(expect.objectContaining({ absolute: true }));
      });

      it('fails a job whose template is gone instead of dispatching it', async () => {
        givenWorkerAndQueue(buildWorker(), [templateJob('j1')]);
        givenTemplates([
          { id: 't1', bucket: 'artifacts', objectKey: 'k1', updatedAt: new Date(5) },
        ]);

        const result = await service.getNextJobs('worker-uuid', 1);

        expect(result).toEqual([]);
        // Fails the job (only while IN_PROGRESS) and logs why: see
        // JobsRegistryService.handleJobError
        expect(mockJobsRegistry.handleJobError).toHaveBeenCalledWith(
          { jobId: 'j1', data: {} },
          expect.objectContaining({ id: 'j1' }),
          new Error('A custom template of this run no longer exists'),
        );
      });

      it('still dispatches the rest of the batch when failing a job throws', async () => {
        givenWorkerAndQueue(buildWorker(), [
          templateJob('j1'),
          { id: 'j2', retryCount: 0, tool: { id: 'tool-1', name: 'nuclei' }, asset: { id: 'a-j2', value: 'x' }, config: {} },
        ]);
        givenTemplates([
          { id: 't1', bucket: 'artifacts', objectKey: 'k1', updatedAt: new Date(5) },
        ]);
        mockJobsRegistry.handleJobError.mockRejectedValue(new Error('db down'));

        const result = await service.getNextJobs('worker-uuid', 2);

        expect(result.map((j) => (j as { id: string }).id)).toEqual(['j2']);
      });
    });
  });
});
