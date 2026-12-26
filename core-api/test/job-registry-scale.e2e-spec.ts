import {
  JOB_MAX_RETRIES,
  JOB_PENDING_EXPIRY_REASON,
  WORKER_TIMEOUT,
} from '@/common/constants/app.constants';
import {
  BullMQName,
  DataKind,
  EventTriggerType,
  JobPriority,
  JobRunType,
  JobStatus,
  ToolCategory,
  WorkerScope,
  WorkerType,
} from '@/common/enums/enum';
import { Asset } from '@/modules/assets/entities/assets.entity';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import { JobHistory } from '@/modules/jobs-registry/entities/job-history.entity';
import { Job } from '@/modules/jobs-registry/entities/job.entity';
import { JobDispatchService } from '@/modules/jobs-registry/job-dispatch.service';
import { JobHistoryQueryService } from '@/modules/jobs-registry/job-history-query.service';
import { JobPendingExpiryService } from '@/modules/jobs-registry/job-pending-expiry.service';
import {
  JobsRegistryService,
  RUN_ALREADY_FINISHED_MESSAGE,
} from '@/modules/jobs-registry/jobs-registry.service';
import { WorkflowRunnerService } from '@/modules/jobs-registry/workflow-runner.service';
import { RUN_STATUS_SQL } from '@/modules/projects/provenance';
import {
  Target,
  TargetSource,
  TargetType,
} from '@/modules/targets/entities/target.entity';
import { Tool } from '@/modules/tools/entities/tools.entity';
import { WorkerInstance } from '@/modules/workers/entities/worker.entity';
import {
  WORKER_STREAM_CANCEL_REPLAY_PREFIX,
  WorkerStreamRegistry,
} from '@/modules/workers/worker-stream-registry.service';
import { RedisService } from '@/services/redis/redis.service';
import { WorkersService } from '@/modules/workers/workers.service';
import { Workflow } from '@/modules/workflows/entities/workflow.entity';
import {
  ProxyProtocol,
  WorkspaceProxy,
} from '@/modules/workspace-proxies/entities/workspace-proxy.entity';
import { getQueueToken } from '@nestjs/bullmq';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { Subject } from 'rxjs';
import { In, type DataSource } from 'typeorm';
import { closeTestApp, createTestApp } from './helpers/app';
import { createUserWithWorkspace } from './helpers/workspace';
import { removeConnectorWorkers, seedConnectorWorker } from './helpers/workers';

// No tool is built in; the app under test reads this spec's test-only list.
let mockBuiltInTools: Tool[] = [];
jest.mock('@/modules/tools/tools-provider/built-in-tools', () => ({
  get builtInTools() {
    return mockBuiltInTools;
  },
}));

/**
 * The job registry's behaviour under load, against the real database: the
 * claim, job creation, run advancement and worker rejoin paths whose
 * correctness depends on SQL (locks, transactions, batch limits) that the
 * mocked unit specs cannot see.
 */
describe('Job registry at scale (e2e)', () => {
  jest.setTimeout(120_000);

  let app: Awaited<ReturnType<typeof createTestApp>>;
  let dataSource: DataSource;
  let workspaceId: string;
  let targetId: string;
  let asset: Asset;
  // No tool is built in any more (subfinder/httpx/naabu/screenshot are
  // connectors), but the CLI claim path still needs one that carries a
  // command: a test-only built-in, registered for this spec only.
  let builtInTool: Tool;

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;

    const { workspace } = await createUserWithWorkspace(app.server, 'scale');
    workspaceId = workspace.id;

    const domain = `e2e-scale-${Date.now()}.example.com`;
    const target = await dataSource.getRepository(Target).save({
      value: domain,
      type: TargetType.DOMAIN,
      source: TargetSource.MANUAL,
      workspaceId,
      lastDiscoveredAt: new Date(),
      reScanCount: 0,
    });
    targetId = target.id;
    asset = await dataSource.getRepository(Asset).save({
      value: domain,
      targetId,
      isPrimary: true,
      isEnabled: true,
    });
    builtInTool = await dataSource.getRepository(Tool).save({
      name: `e2e-host-probe-${randomUUID()}`,
      categories: [
        {
          name: ToolCategory.SCREENSHOT,
          targetTypes: [TargetType.DOMAIN],
          inputs: [DataKind.WEB],
          produces: [],
        },
      ],
      description: 'e2e built-in fixture',
      version: '1.0.0',
      command: 'host-probe {{value}}',
      type: WorkerType.BUILT_IN,
      isBuiltIn: true,
      isOfficialSupport: true,
      priority: JobPriority.MEDIUM,
    } as Tool);
    mockBuiltInTools = [builtInTool];
  });

  afterEach(async () => {
    if (asset) {
      await dataSource.getRepository(Job).delete({ asset: { id: asset.id } });
    }
  });

  afterAll(async () => {
    mockBuiltInTools = [];
    if (targetId) {
      // Cascades to assets and their jobs.
      await dataSource.getRepository(Target).delete({ id: targetId });
    }
    if (builtInTool) {
      await dataSource.getRepository(Tool).delete({ id: builtInTool.id });
    }
    await dataSource
      .getRepository(WorkerInstance)
      .delete({ workspaceId });
    await closeTestApp(app?.app);
  });

  async function createWorker(): Promise<WorkerInstance> {
    return dataSource.getRepository(WorkerInstance).save({
      token: randomUUID(),
      name: 'e2e-scale-worker',
      type: WorkerType.BUILT_IN,
      scope: WorkerScope.WORKSPACE,
      workspaceId,
      runMode: 'cli',
      // Written from node, like every heartbeat: the column's database default
      // is in the server's zone and reads back shifted on a non-UTC host.
      lastSeenAt: new Date(),
    });
  }

  async function createPendingJobs(count: number): Promise<Job[]> {
    const history = await dataSource
      .getRepository(JobHistory)
      .save({ jobHistoryName: 'e2e-scale' });
    const base = Date.now();
    const rows = Array.from({ length: count }, (_, i) => ({
      id: randomUUID(),
      jobName: builtInTool.name,
      status: JobStatus.PENDING,
      category: 'screenshot',
      command: 'host-probe {{value}}',
      priority: 4,
      asset: { id: asset.id },
      tool: { id: builtInTool.id },
      jobHistory: { id: history.id },
      // Distinct timestamps give the queue a deterministic order.
      createdAt: new Date(base + i),
    }));
    await dataSource.getRepository(Job).insert(rows as never);
    return rows as unknown as Job[];
  }

  describe('job creation', () => {
    const HOSTS = 50_000;
    const createdTargets: string[] = [];

    // naabu is a connector: its jobs need a node-mode worker in the workspace.
    beforeAll(async () => {
      await seedConnectorWorker(dataSource, workspaceId);
    });

    afterAll(async () => {
      for (const id of createdTargets) {
        await dataSource.getRepository(Target).delete({ id });
      }
      await removeConnectorWorkers(dataSource, workspaceId);
    });

    /** A domain target with `hosts` enabled assets, inserted in bulk. */
    async function createTargetWithHosts(hosts: number): Promise<Target> {
      const domain = `e2e-hosts-${hosts}-${Date.now()}.example.com`;
      const target = await dataSource.getRepository(Target).save({
        value: domain,
        type: TargetType.DOMAIN,
        source: TargetSource.MANUAL,
        workspaceId,
        lastDiscoveredAt: new Date(),
        reScanCount: 0,
      });
      createdTargets.push(target.id);
      const assets = Array.from({ length: hosts }, (_, i) => ({
        value: `h${i}.${domain}`,
        targetId: target.id,
        isPrimary: i === 0,
        isEnabled: true,
      }));
      for (let i = 0; i < assets.length; i += 1_000) {
        await dataSource.getRepository(Asset).insert(assets.slice(i, i + 1_000));
      }
      return target;
    }

    // naabu is a preinstalled connector with host input and no required config,
    // so a step over hosts creates one job per host.
    function hostTool(): Promise<Tool> {
      return dataSource.getRepository(Tool).findOneByOrFail({ name: 'naabu' });
    }

    it(`creates one job per host for a step over ${HOSTS} hosts`, async () => {
      // Given
      const target = await createTargetWithHosts(HOSTS);

      // When
      const started = Date.now();
      const jobs = await app.app.get(JobsRegistryService).createNewJob({
        tool: await hostTool(),
        targetIds: [target.id],
        workspaceId,
        jobName: 'e2e-big-step',
      });
      const elapsedMs = Date.now() - started;

      // Then: every host got a job, and every job is in the database
      expect(jobs).toHaveLength(HOSTS);
      const stored = await dataSource
        .getRepository(Job)
        .count({ where: { asset: { targetId: target.id } } });
      expect(stored).toBe(HOSTS);
      // Recorded for the PR description; not a pass/fail threshold.
      process.stdout.write(`createNewJob(${HOSTS} hosts) took ${elapsedMs} ms\n`);
    }, 600_000);

    it('writes the same job row the previous save() did', async () => {
      // Given
      const target = await createTargetWithHosts(1);
      const tool = await hostTool();

      // When
      const [job] = await app.app.get(JobsRegistryService).createNewJob({
        tool,
        targetIds: [target.id],
        workspaceId,
        jobName: 'e2e-row-shape',
        priority: 2,
      });

      // Then: the returned entity carries the generated columns, and the row
      // has every field and relation the dispatch path reads
      expect(job.createdAt).toBeInstanceOf(Date);
      const row = await dataSource.getRepository(Job).findOneOrFail({
        where: { id: job.id },
        relations: { asset: true, tool: true, jobHistory: true },
      });
      expect(row).toMatchObject({
        status: JobStatus.PENDING,
        category: 'ports_scanner',
        // A varchar column: it always reads back as a string.
        priority: '2',
        isSaveRawResult: false,
        isSaveData: true,
        isPublishEvent: false,
        retryCount: 0,
        workerId: null,
        pickJobAt: null,
        // A connector job carries its host as an input, not as a command line.
        inputs: { target: `h0.${target.value}` },
        config: null,
        configProfileId: null,
      });
      expect(row.command).toBeNull();
      expect(row.asset.targetId).toBe(target.id);
      expect(row.tool.id).toBe(tool.id);
      expect(row.jobHistory.id).toBeTruthy();
    });

    it("leaves no job behind when the caller's transaction rolls back", async () => {
      // Given: a step created on a transaction that is then rolled back
      const target = await createTargetWithHosts(3);
      const tool = await hostTool();
      const history = await dataSource
        .getRepository(JobHistory)
        .save({ jobHistoryName: 'e2e-rollback' });
      const runner = dataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();

      // When
      try {
        const jobs = await app.app.get(JobsRegistryService).createNewJob(
          {
            tool,
            targetIds: [target.id],
            workspaceId,
            jobHistory: history,
          },
          { manager: runner.manager },
        );
        expect(jobs).toHaveLength(3);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }

      // Then
      const stored = await dataSource
        .getRepository(Job)
        .count({ where: { jobHistory: { id: history.id } } });
      expect(stored).toBe(0);
    });

    it('leaves no pending job in a run cancelled while its jobs are inserted (#1014)', async () => {
      // Given: a cancel holding the run row, as `cancelJobHistory` does
      const target = await createTargetWithHosts(3);
      const tool = await hostTool();
      const history = await dataSource
        .getRepository(JobHistory)
        .save({ jobHistoryName: 'e2e-cancel-during-insert' });
      const cancel = dataSource.createQueryRunner();
      await cancel.connect();
      await cancel.startTransaction();
      let created: Promise<Job[]> | undefined;
      try {
        await cancel.query(
          `SELECT 1 FROM job_histories WHERE id = $1 FOR NO KEY UPDATE`,
          [history.id],
        );

        // When: jobs are created for that run without a caller transaction
        created = app.app.get(JobsRegistryService).createNewJob({
          tool,
          targetIds: [target.id],
          workspaceId,
          jobHistory: history,
        });
        const early = await Promise.race([
          created.then(() => 'finished'),
          new Promise<'waiting'>((resolve) =>
            setTimeout(() => resolve('waiting'), 500),
          ),
        ]);
        // Then: the insert waits for the cancel instead of racing it
        expect(early).toBe('waiting');
        await cancel.query(
          `UPDATE job_histories SET "isCompleted" = true WHERE id = $1`,
          [history.id],
        );
        await cancel.commitTransaction();
      } catch (error) {
        await cancel.rollbackTransaction();
        throw error;
      } finally {
        await cancel.release();
      }

      // and finds the run closed: nothing of it is left to claim
      await expect(created).resolves.toEqual([]);
      const pending = await dataSource.getRepository(Job).count({
        where: { jobHistory: { id: history.id }, status: JobStatus.PENDING },
      });
      expect(pending).toBe(0);
    });
  });

  describe('run advancement', () => {
    const STEP_JOBS = 2_000;
    let workflowId: string | undefined;
    let stepTargetId: string | undefined;
    let burstWorkflowId: string | undefined;
    let burstTargetId: string | undefined;

    // The steps run connectors, whose jobs need a node-mode worker.
    beforeAll(async () => {
      await seedConnectorWorker(dataSource, workspaceId);
    });

    afterAll(async () => {
      await removeConnectorWorkers(dataSource, workspaceId);
      if (workflowId) {
        // Cascades to its runs and their jobs.
        await dataSource.getRepository(Workflow).delete({ id: workflowId });
      }
      if (stepTargetId) {
        await dataSource.getRepository(Target).delete({ id: stepTargetId });
      }
      if (burstWorkflowId) {
        await dataSource.getRepository(Workflow).delete({ id: burstWorkflowId });
      }
      if (burstTargetId) {
        await dataSource.getRepository(Target).delete({ id: burstTargetId });
      }
    });

    it(`advances a ${STEP_JOBS}-job step once it drains, not once per job`, async () => {
      // Given: a two-step run (naabu → httpx) whose first step has STEP_JOBS jobs
      const domain = `e2e-advance-${Date.now()}.example.com`;
      const target = await dataSource.getRepository(Target).save({
        value: domain,
        type: TargetType.DOMAIN,
        source: TargetSource.MANUAL,
        workspaceId,
        lastDiscoveredAt: new Date(),
        reScanCount: 0,
      });
      stepTargetId = target.id;
      const hosts = Array.from({ length: STEP_JOBS }, (_, i) => ({
        value: `h${i}.${domain}`,
        targetId: target.id,
        isPrimary: i === 0,
        isEnabled: true,
      }));
      for (let i = 0; i < hosts.length; i += 1_000) {
        await dataSource.getRepository(Asset).insert(hosts.slice(i, i + 1_000));
      }
      const workflow = await dataSource.getRepository(Workflow).save({
        name: 'e2e advance',
        filePath: `e2e-advance-${Date.now()}.yaml`,
        workspace: { id: workspaceId },
        content: {
          name: 'e2e advance',
          on: { target: [] },
          jobs: {
            port_scan: { run: 'naabu' },
            http_probe: { run: 'httpx', needs: ['port_scan'] },
          },
        },
      } as unknown as Workflow);
      workflowId = workflow.id;
      const runner = app.app.get(WorkflowRunnerService);
      const { jobHistory } = await runner.startRun({
        workflow,
        workspaceId,
        jobName: 'e2e-advance',
        targetIds: [target.id],
      });
      const runId = jobHistory!.id;
      const jobs = await dataSource.getRepository(Job).find({
        where: { jobHistory: { id: runId } },
        relations: { tool: true },
      });
      expect(jobs).toHaveLength(STEP_JOBS);
      const advance = jest.spyOn(
        runner as unknown as { advance: () => Promise<unknown> },
        'advance',
      );

      // When: every job finishes the way JobResultProcessor finishes it —
      // committed first, then handed to the engine — ten at a time
      const started = Date.now();
      let next = 0;
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          while (next < jobs.length) {
            const job = jobs[next++];
            await dataSource
              .getRepository(Job)
              .update(
                { id: job.id },
                { status: JobStatus.COMPLETED, completedAt: new Date() },
              );
            await runner.onJobTerminal({ ...job, jobHistory: { id: runId } } as Job);
          }
        }),
      );
      const elapsedMs = Date.now() - started;
      const advances = advance.mock.calls.length;
      advance.mockRestore();
      // Recorded for the PR description; not a pass/fail threshold.
      process.stdout.write(
        `${STEP_JOBS} job completions: ${advances} advance(s), ${elapsedMs} ms\n`,
      );

      // Then: the run moved on and finished (httpx has no service to probe),
      // with a handful of advances instead of one per job
      const run = await dataSource
        .getRepository(JobHistory)
        .findOneByOrFail({ id: runId });
      expect(run.steps).toMatchObject({
        port_scan: { status: 'done', jobs: STEP_JOBS },
        http_probe: { status: 'skipped', reason: 'no-inputs' },
      });
      expect(run.isCompleted).toBe(true);
      expect(advances).toBeGreaterThanOrEqual(1);
      expect(advances).toBeLessThanOrEqual(10);
    }, 600_000);

    it('survives every job of a step finishing at the same instant', async () => {
      // Given: a 20-job step whose jobs all commit before any reaches the
      // engine, so each of them sees the step drained
      const domain = `e2e-burst-${Date.now()}.example.com`;
      const target = await dataSource.getRepository(Target).save({
        value: domain,
        type: TargetType.DOMAIN,
        source: TargetSource.MANUAL,
        workspaceId,
        lastDiscoveredAt: new Date(),
        reScanCount: 0,
      });
      burstTargetId = target.id;
      await dataSource.getRepository(Asset).insert(
        Array.from({ length: 20 }, (_, i) => ({
          value: `h${i}.${domain}`,
          targetId: target.id,
          isPrimary: i === 0,
          isEnabled: true,
        })),
      );
      const workflow = await dataSource.getRepository(Workflow).save({
        name: 'e2e burst',
        filePath: `e2e-burst-${Date.now()}.yaml`,
        workspace: { id: workspaceId },
        content: {
          name: 'e2e burst',
          on: { target: [] },
          jobs: {
            port_scan: { run: 'naabu' },
            http_probe: { run: 'httpx', needs: ['port_scan'] },
          },
        },
      } as unknown as Workflow);
      burstWorkflowId = workflow.id;
      const runner = app.app.get(WorkflowRunnerService);
      const { jobHistory } = await runner.startRun({
        workflow,
        workspaceId,
        jobName: 'e2e-burst',
        targetIds: [target.id],
      });
      const runId = jobHistory!.id;
      const jobs = await dataSource.getRepository(Job).find({
        where: { jobHistory: { id: runId } },
        relations: { tool: true },
      });
      await dataSource
        .getRepository(Job)
        .update(
          { jobHistory: { id: runId } },
          { status: JobStatus.COMPLETED, completedAt: new Date() },
        );

      // When: all of them reach the engine together
      const outcome = await Promise.race([
        Promise.all(
          jobs.map((job) =>
            runner.onJobTerminal({ ...job, jobHistory: { id: runId } } as Job),
          ),
        ).then(() => 'done' as const),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 60_000)),
      ]);

      // Then: no pool exhaustion, and the run finished exactly once
      expect(outcome).toBe('done');
      const run = await dataSource
        .getRepository(JobHistory)
        .findOneByOrFail({ id: runId });
      expect(run.isCompleted).toBe(true);
      expect(run.steps).toMatchObject({
        port_scan: { status: 'done', jobs: 20 },
        http_probe: { status: 'skipped', reason: 'no-inputs' },
      });
    }, 120_000);
  });

  describe('worker rejoin', () => {
    async function inProgressJobsOf(worker: WorkerInstance, count: number) {
      const jobs = await createPendingJobs(count);
      await dataSource.getRepository(Job).update(
        jobs.map((job) => job.id),
        { status: JobStatus.IN_PROGRESS, workerId: worker.id, pickJobAt: new Date() },
      );
      return jobs.map((job) => job.id);
    }

    async function statusOf(ids: string[]): Promise<Record<string, string>> {
      const rows = await dataSource
        .getRepository(Job)
        .find({ where: ids.map((id) => ({ id })), select: { id: true, status: true } });
      return Object.fromEntries(rows.map((row) => [row.id, row.status]));
    }

    it('keeps the jobs a rejoining worker still runs and requeues the rest', async () => {
      // Given: a worker with three jobs in progress
      const worker = await createWorker();
      const [kept, alsoKept, lost] = await inProgressJobsOf(worker, 3);

      // When: it rejoins reporting two of them, plus garbage
      await app.app.get(WorkersService).join(
        { apiKey: 'unused', token: worker.token },
        { runningJobIds: [kept, alsoKept, 'not-a-uuid', randomUUID()] },
      );

      // Then
      expect(await statusOf([kept, alsoKept, lost])).toEqual({
        [kept]: JobStatus.IN_PROGRESS,
        [alsoKept]: JobStatus.IN_PROGRESS,
        [lost]: JobStatus.PENDING,
      });
    });

    it('requeues every job of a worker that reports none, as before', async () => {
      // Given
      const worker = await createWorker();
      const ids = await inProgressJobsOf(worker, 2);

      // When: an older worker build rejoins
      await app.app
        .get(WorkersService)
        .join({ apiKey: 'unused', token: worker.token });

      // Then
      expect(Object.values(await statusOf(ids))).toEqual([
        JobStatus.PENDING,
        JobStatus.PENDING,
      ]);
    });

    it("never touches another worker's jobs", async () => {
      // Given: two workers, the second one rejoining
      const owner = await createWorker();
      const rejoining = await createWorker();
      const [owned] = await inProgressJobsOf(owner, 1);

      // When
      await app.app
        .get(WorkersService)
        .join({ apiKey: 'unused', token: rejoining.token }, { runningJobIds: [] });

      // Then
      expect(await statusOf([owned])).toEqual({ [owned]: JobStatus.IN_PROGRESS });
    });

    it('leaves the jobs with the worker when its alive stream drops', async () => {
      // Given
      const worker = await createWorker();
      const ids = await inProgressJobsOf(worker, 2);

      // When
      await app.app.get(WorkersService).workerDisconnected(worker.id);

      // Then
      expect(Object.values(await statusOf(ids))).toEqual([
        JobStatus.IN_PROGRESS,
        JobStatus.IN_PROGRESS,
      ]);
    });
  });

  describe('stale-worker sweep', () => {
    it('requeues exactly the jobs it requeued before', async () => {
      // Given: one job per case the sweep has to tell apart
      const alive = await createWorker();
      const goneWorkerId = randomUUID();
      const [orphaned, ownedByAlive, unowned, retryable, exhausted, done] =
        await createPendingJobs(6);
      const repo = dataSource.getRepository(Job);
      await repo.update(orphaned.id, { status: JobStatus.IN_PROGRESS, workerId: goneWorkerId });
      await repo.update(ownedByAlive.id, { status: JobStatus.IN_PROGRESS, workerId: alive.id });
      await repo.update(unowned.id, { status: JobStatus.IN_PROGRESS });
      await repo.update(retryable.id, { status: JobStatus.FAILED, retryCount: 1 });
      await repo.update(exhausted.id, { status: JobStatus.FAILED, retryCount: 4 });
      await repo.update(done.id, { status: JobStatus.COMPLETED });

      // When
      await app.app.get(WorkersService).autoCleanupWorkersAndJobs();

      // Then
      const rows = await repo.find({
        where: [orphaned, ownedByAlive, unowned, retryable, exhausted, done].map(
          (job) => ({ id: job.id }),
        ),
        select: { id: true, status: true, workerId: true },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(orphaned.id)).toMatchObject({ status: JobStatus.PENDING, workerId: null });
      expect(byId.get(ownedByAlive.id)).toMatchObject({ status: JobStatus.IN_PROGRESS });
      expect(byId.get(unowned.id)).toMatchObject({ status: JobStatus.IN_PROGRESS });
      expect(byId.get(retryable.id)).toMatchObject({ status: JobStatus.PENDING });
      expect(byId.get(exhausted.id)).toMatchObject({ status: JobStatus.FAILED });
      expect(byId.get(done.id)).toMatchObject({ status: JobStatus.COMPLETED });
    });

    it('leaves an undispatchable job failed instead of requeueing it', async () => {
      // Given: a claimed job that dispatch refused (e.g. a built-in tool in a
      // workspace with upstream proxies), which no retry can change
      const [refused] = await createPendingJobs(1);
      const repo = dataSource.getRepository(Job);
      await repo.update(refused.id, { status: JobStatus.IN_PROGRESS });
      await app.app
        .get(JobsRegistryService)
        .failUndispatchableJob(refused.id, 'Not dispatched: reason');

      // When
      await app.app.get(WorkersService).autoCleanupWorkersAndJobs();

      // Then
      expect(await repo.findOneByOrFail({ id: refused.id })).toMatchObject({
        status: JobStatus.FAILED,
      });
    });

    it('revisits a retained workspace worker only while it holds running jobs', async () => {
      // Given: two workspace workers offline past the timeout, one still
      // holding a running job
      const workers = dataSource.getRepository(WorkerInstance);
      const idle = await createWorker();
      const busy = await createWorker();
      await workers.update([idle.id, busy.id], {
        lastSeenAt: new Date(Date.now() - 2 * WORKER_TIMEOUT),
      });
      const [running] = await createPendingJobs(1);
      await dataSource
        .getRepository(Job)
        .update(running.id, { status: JobStatus.IN_PROGRESS, workerId: busy.id });
      const service = app.app.get(WorkersService);
      const release = jest.spyOn(service, 'releaseWorkerJobs');

      // When
      let releasedWorkerIds: string[];
      try {
        await service.autoCleanupWorkersAndJobs();
        releasedWorkerIds = release.mock.calls.map(([workerId]) => workerId);
      } finally {
        release.mockRestore();
      }

      // Then: only the busy worker is revisited, and both identities survive
      expect(releasedWorkerIds).toContain(busy.id);
      expect(releasedWorkerIds).not.toContain(idle.id);
      expect(
        await dataSource.getRepository(Job).findOneByOrFail({ id: running.id }),
      ).toMatchObject({ status: JobStatus.PENDING });
      expect(await workers.existsBy({ id: idle.id })).toBe(true);
      expect(await workers.existsBy({ id: busy.id })).toBe(true);
    });
  });

  describe('worker removal', () => {
    it('requeues the running jobs and revokes the token', async () => {
      // Given
      const worker = await createWorker();
      const [running] = await createPendingJobs(1);
      await dataSource
        .getRepository(Job)
        .update(running.id, { status: JobStatus.IN_PROGRESS, workerId: worker.id });
      const service = app.app.get(WorkersService);

      // When
      await service.removeWorker(worker.id, workspaceId);

      // Then
      expect(
        await dataSource.getRepository(Job).findOneByOrFail({ id: running.id }),
      ).toMatchObject({ status: JobStatus.PENDING });
      expect(await service.validateWorkerToken(worker.token)).toBeNull();
      await expect(
        service.join({ apiKey: 'consumed-join-key', token: worker.token }),
      ).rejects.toThrow();
    });

    it("never removes another workspace's worker", async () => {
      // Given
      const worker = await createWorker();

      // When / Then
      await expect(
        app.app.get(WorkersService).removeWorker(worker.id, randomUUID()),
      ).rejects.toThrow('Worker not found');
      expect(
        await dataSource.getRepository(WorkerInstance).existsBy({ id: worker.id }),
      ).toBe(true);
    });
  });

  describe('claim', () => {
    it('skips a job another transaction holds instead of waiting for it', async () => {
      // Given: two pending jobs, the oldest locked by an open transaction
      const worker = await createWorker();
      const [first, second] = await createPendingJobs(2);
      const blocker = dataSource.createQueryRunner();
      await blocker.connect();
      await blocker.startTransaction();
      await blocker.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [
        first.id,
      ]);

      try {
        // When: a worker claims while the head of the queue is locked
        const claim = app.app
          .get(JobDispatchService)
          .getNextJobs(worker.id, 1);
        const outcome = await Promise.race([
          claim.then((jobs) => ({ jobs })),
          new Promise<'blocked'>((resolve) =>
            setTimeout(() => resolve('blocked'), 5_000),
          ),
        ]);

        // Then: it gets the next job right away
        expect(outcome).not.toBe('blocked');
        expect((outcome as { jobs: Job[] }).jobs.map((job) => job.id)).toEqual([
          second.id,
        ]);
      } finally {
        await blocker.rollbackTransaction();
        await blocker.release();
      }
    });
  });

  // cancelJob's isRetriedFailedJob mirrors the sweep's SQL by hand: if they
  // drift, a cancelled job would be retried, or a retried one refused.
  it('keeps a cancelled job with retries left out of the stale-worker sweep', async () => {
    const [job] = await createPendingJobs(1);
    await dataSource
      .getRepository(Job)
      .update(
        { id: job.id },
        { status: JobStatus.FAILED, retryCount: JOB_MAX_RETRIES - 1 },
      );

    await app.app.get(JobsRegistryService).cancelJob(workspaceId, job.id);
    await app.app.get(WorkersService).autoCleanupWorkersAndJobs();

    const row = await dataSource
      .getRepository(Job)
      .findOneByOrFail({ id: job.id });
    expect(row.status).toBe(JobStatus.CANCELLED);
  });

  describe('cancel racing a claim (#994)', () => {
    // A claim commits PENDING -> IN_PROGRESS with its worker. A cancel that
    // read the job before that commit saw it pending and told no worker to
    // stop, so the claimer ran the whole scan of a cancelled job.
    async function claimInOpenTransaction(jobId: string, workerId: string) {
      const claim = dataSource.createQueryRunner();
      await claim.connect();
      await claim.startTransaction();
      await claim.query(
        `UPDATE jobs SET status = $2, "workerId" = $3 WHERE id = $1`,
        [jobId, JobStatus.IN_PROGRESS, workerId],
      );
      return claim;
    }

    async function commitAfterCancelWaits(
      claim: Awaited<ReturnType<typeof claimInOpenTransaction>>,
      cancel: Promise<unknown>,
    ) {
      try {
        const early = await Promise.race([
          cancel.then(() => 'finished'),
          new Promise<'waiting'>((resolve) =>
            setTimeout(() => resolve('waiting'), 500),
          ),
        ]);
        // The cancel must wait for the claim it races, not decide on the
        // row as it was before.
        expect(early).toBe('waiting');
        await claim.commitTransaction();
      } catch (error) {
        await claim.rollbackTransaction();
        throw error;
      } finally {
        await claim.release();
      }
      await cancel;
    }

    let publishCancel: jest.SpyInstance;
    beforeEach(() => {
      publishCancel = jest
        .spyOn(app.app.get(WorkerStreamRegistry), 'publishCancel')
        .mockResolvedValue(undefined);
    });
    afterEach(() => publishCancel.mockRestore());

    it('cancelJob stops the job on the worker whose claim it waited for', async () => {
      const worker = await createWorker();
      const [job] = await createPendingJobs(1);
      const claim = await claimInOpenTransaction(job.id, worker.id);

      await commitAfterCancelWaits(
        claim,
        app.app.get(JobsRegistryService).cancelJob(workspaceId, job.id),
      );

      expect(publishCancel).toHaveBeenCalledWith({
        workerId: worker.id,
        jobId: job.id,
        reason: 'cancelled by user',
        runGeneration: 0,
      });
      const row = await dataSource
        .getRepository(Job)
        .findOneByOrFail({ id: job.id });
      expect(row.status).toBe(JobStatus.CANCELLED);
    });

    it('cancelJobHistory stops a job of the run claimed while it ran', async () => {
      const worker = await createWorker();
      const [claimed, queued] = await createPendingJobs(2);
      const run = await dataSource
        .getRepository(Job)
        .findOneOrFail({ where: { id: claimed.id }, relations: { jobHistory: true } });
      const claim = await claimInOpenTransaction(claimed.id, worker.id);

      await commitAfterCancelWaits(
        claim,
        app.app
          .get(JobsRegistryService)
          .cancelJobHistory(workspaceId, run.jobHistory.id),
      );

      expect(publishCancel).toHaveBeenCalledTimes(1);
      expect(publishCancel).toHaveBeenCalledWith({
        workerId: worker.id,
        jobId: claimed.id,
        reason: 'run cancelled by user',
        runGeneration: 0,
      });
      const rows = await dataSource
        .getRepository(Job)
        .findBy({ id: In([claimed.id, queued.id]) });
      expect(rows.map((row) => row.status)).toEqual([
        JobStatus.CANCELLED,
        JobStatus.CANCELLED,
      ]);
    });

    it('cancelJobHistory also cancels the jobs an advance commits while it waits', async () => {
      const [existing] = await createPendingJobs(1);
      const { jobHistory } = await dataSource
        .getRepository(Job)
        .findOneOrFail({ where: { id: existing.id }, relations: { jobHistory: true } });
      // An advance holds the run row and inserts the next step's jobs; once it
      // commits, a worker could claim one before the cancel's bulk update.
      const advance = dataSource.createQueryRunner();
      await advance.connect();
      await advance.startTransaction();
      await advance.query(
        `SELECT 1 FROM job_histories WHERE id = $1 FOR NO KEY UPDATE`,
        [jobHistory.id],
      );
      const nextStepJobId = randomUUID();
      await advance.manager.insert(Job, {
        id: nextStepJobId,
        jobName: builtInTool.name,
        status: JobStatus.PENDING,
        category: 'screenshot',
        command: 'host-probe {{value}}',
        priority: 4,
        asset: { id: asset.id },
        tool: { id: builtInTool.id },
        jobHistory: { id: jobHistory.id },
      } as never);

      await commitAfterCancelWaits(
        advance,
        app.app
          .get(JobsRegistryService)
          .cancelJobHistory(workspaceId, jobHistory.id),
      );

      const row = await dataSource
        .getRepository(Job)
        .findOneByOrFail({ id: nextStepJobId });
      expect(row.status).toBe(JobStatus.CANCELLED);
    });
  });

  describe('cancel replay after a stream reconnect (#994)', () => {
    async function framesOfNewStream(
      workerId: string,
      { runGeneration = false } = {},
    ) {
      const registry = app.app.get(WorkerStreamRegistry);
      const subject = new Subject<Record<string, unknown>>();
      const frames: Record<string, unknown>[] = [];
      subject.subscribe((frame) => frames.push(frame));
      // register starts the replay without awaiting it: await that promise
      // itself, so an empty result means nothing was replayed, not "not yet".
      const replay = jest.spyOn(
        registry as unknown as {
          replayCancels: (...args: unknown[]) => Promise<void>;
        },
        'replayCancels',
      );
      try {
        registry.register(workerId, subject);
        // What the register frame of a capable worker asks for.
        if (runGeneration) registry.replaySupersededCancels(workerId, subject);
        await Promise.all(replay.mock.results.map(({ value }) => value as unknown));
      } finally {
        replay.mockRestore();
        registry.unregister(workerId, subject);
      }
      return frames;
    }

    it('replays a cancel published while no stream was held, only for its run', async () => {
      const workerId = (await createWorker()).id;
      const [job] = await createPendingJobs(1);
      const jobId = job.id;
      await dataSource
        .getRepository(Job)
        .update({ id: jobId }, { status: JobStatus.CANCELLED, workerId });
      const registry = app.app.get(WorkerStreamRegistry);
      // The live event reaches nobody, as while the worker reconnects. Stopped
      // at the publish, so it cannot reach the stream opened below either.
      const live = jest
        .spyOn(app.app.get(RedisService), 'publish')
        .mockResolvedValue(0);
      try {
        await registry.publishCancel({
          workerId,
          jobId,
          reason: 'cancelled by user',
          runGeneration: 0,
        });

        expect(await framesOfNewStream(workerId)).toEqual([
          { cancel: { jobId, reason: 'cancelled by user', runGeneration: 0 } },
        ]);

        // Re-run, claimed again by the same worker: same job id, not cancelled.
        await app.app.get(JobsRegistryService).reRunJob(workspaceId, jobId);
        await dataSource
          .getRepository(Job)
          .update({ id: jobId }, { status: JobStatus.IN_PROGRESS, workerId });
        expect(await framesOfNewStream(workerId)).toEqual([]);
        // A worker that honours run generations is still told to stop run 0:
        // its container may be running, and it leaves run 1 alone.
        expect(
          await framesOfNewStream(workerId, { runGeneration: true }),
        ).toEqual([
          { cancel: { jobId, reason: 'cancelled by user', runGeneration: 0 } },
        ]);

        // That run cancelled too (#1015): only its own cancel is replayed,
        // never the one of run 0.
        await dataSource
          .getRepository(Job)
          .update({ id: jobId }, { status: JobStatus.CANCELLED });
        await registry.publishCancel({
          workerId,
          jobId,
          reason: 'run cancelled by user',
          runGeneration: 1,
        });
        live.mockRestore();
        expect(await framesOfNewStream(workerId)).toEqual([
          { cancel: { jobId, reason: 'run cancelled by user', runGeneration: 1 } },
        ]);
      } finally {
        live.mockRestore();
        await app.app
          .get(RedisService)
          .client.del(`${WORKER_STREAM_CANCEL_REPLAY_PREFIX}${workerId}`);
      }
    });
  });

  describe('result of an earlier run (#1009)', () => {
    async function settled(queueJobId: string): Promise<void> {
      const queue = app.app.get<Queue>(getQueueToken(BullMQName.JOB_RESULT));
      // Removed on completion and on final failure.
      for (let i = 0; i < 200; i++) {
        if (!(await queue.getJob(queueJobId))) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`result ${queueJobId} was not processed`);
    }

    it('is discarded, while the current run takes its own', async () => {
      // Given: a job re-run once, claimed again by the same worker
      const worker = await createWorker();
      const [job] = await createPendingJobs(1);
      const jobs = dataSource.getRepository(Job);
      await jobs.update(
        { id: job.id },
        { status: JobStatus.IN_PROGRESS, workerId: worker.id, retryCount: 1 },
      );
      const report = async (runGeneration: number, raw: string) => {
        const { jobId } = await app.app
          .get(JobsRegistryService)
          .updateResultByCategory(
            worker.id,
            { jobId: job.id, error: true, raw, runGeneration },
            ToolCategory.SCREENSHOT,
          );
        await settled(jobId);
        return jobs.findOneOrFail({
          where: { id: job.id },
          relations: { errorLogs: true },
        });
      };

      // When the old execution reports, then the current one
      const afterStale = await report(0, 'old run killed');
      const afterCurrent = await report(1, 'current run failed');

      // Then
      expect(afterStale.status).toBe(JobStatus.IN_PROGRESS);
      expect(afterStale.errorLogs).toEqual([]);
      expect(afterCurrent.status).toBe(JobStatus.FAILED);
      expect(afterCurrent.errorLogs.map((log) => log.logMessage)).toEqual([
        'current run failed',
      ]);
    });
  });

  describe('what a run cancel leaves behind (#1009)', () => {
    const cleanup: { workflowIds: string[]; targetIds: string[] } = {
      workflowIds: [],
      targetIds: [],
    };

    beforeAll(async () => {
      await seedConnectorWorker(dataSource, workspaceId);
    });

    afterAll(async () => {
      for (const id of cleanup.workflowIds) {
        await dataSource.getRepository(Workflow).delete({ id });
      }
      for (const id of cleanup.targetIds) {
        await dataSource.getRepository(Target).delete({ id });
      }
      await removeConnectorWorkers(dataSource, workspaceId);
    });

    /** The run's status as both rollups report it. */
    async function rolledUpStatus(runId: string) {
      const [project] = await dataSource.query<{ status: string }[]>(
        `SELECT ${RUN_STATUS_SQL} AS status FROM job_histories jh WHERE jh.id = $1`,
        [runId],
      );
      const list = await app.app
        .get(JobHistoryQueryService)
        .getManyJobHistories(workspaceId, {
          page: 1,
          limit: 100,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
        });
      return {
        project: project.status,
        list: list.data.find((run) => run.id === runId)?.status,
      };
    }

    /** A port scan → http probe run whose port scan jobs have all completed. */
    async function runBetweenSteps(steps: Record<string, unknown>) {
      const domain = `e2e-between-${randomUUID()}.example.com`;
      const target = await dataSource.getRepository(Target).save({
        value: domain,
        type: TargetType.DOMAIN,
        source: TargetSource.MANUAL,
        workspaceId,
        lastDiscoveredAt: new Date(),
        reScanCount: 0,
      });
      cleanup.targetIds.push(target.id);
      await dataSource.getRepository(Asset).save({
        value: domain,
        targetId: target.id,
        isPrimary: true,
        isEnabled: true,
      });
      const workflow = await dataSource.getRepository(Workflow).save({
        name: 'e2e between steps',
        filePath: `e2e-between-${randomUUID()}.yaml`,
        workspace: { id: workspaceId },
        content: { name: 'e2e between steps', on: { target: [] }, jobs: steps },
      } as unknown as Workflow);
      cleanup.workflowIds.push(workflow.id);
      const { jobHistory } = await app.app.get(WorkflowRunnerService).startRun({
        workflow,
        workspaceId,
        jobName: 'e2e-between',
        targetIds: [target.id],
      });
      const runId = jobHistory!.id;
      // Committed as the result processor does, but the engine has not seen it.
      await dataSource
        .getRepository(Job)
        .update(
          { jobHistory: { id: runId } },
          { status: JobStatus.COMPLETED, completedAt: new Date() },
        );
      return runId;
    }

    it('keeps finished jobs and cancels the ones still to run', async () => {
      // Given: one job in each state
      const finishedAt = new Date('2026-01-01T00:00:00.000Z');
      const states = [
        { status: JobStatus.COMPLETED, completedAt: finishedAt },
        { status: JobStatus.SKIPPED, completedAt: finishedAt },
        { status: JobStatus.CANCELLED, completedAt: finishedAt },
        { status: JobStatus.FAILED, retryCount: JOB_MAX_RETRIES },
        { status: JobStatus.FAILED, retryCount: JOB_MAX_RETRIES - 1 },
        { status: JobStatus.PENDING },
        { status: JobStatus.IN_PROGRESS },
      ];
      const created = await createPendingJobs(states.length);
      const jobs = dataSource.getRepository(Job);
      for (const [i, state] of states.entries()) {
        await jobs.update({ id: created[i].id }, state);
      }
      const { jobHistory } = await jobs.findOneOrFail({
        where: { id: created[0].id },
        relations: { jobHistory: true },
      });

      // When
      await app.app
        .get(JobsRegistryService)
        .cancelJobHistory(workspaceId, jobHistory.id);

      // Then
      const rows = await jobs.findBy({ id: In(created.map((job) => job.id)) });
      const after = created.map(
        (job) => rows.find((row) => row.id === job.id)!,
      );
      expect(after.map((row) => row.status)).toEqual([
        JobStatus.COMPLETED,
        JobStatus.SKIPPED,
        JobStatus.CANCELLED,
        JobStatus.FAILED,
        JobStatus.CANCELLED,
        JobStatus.CANCELLED,
        JobStatus.CANCELLED,
      ]);
      expect(after[0].completedAt).toEqual(after[2].completedAt);
      expect(after[3].completedAt).toBeNull();
      expect(await rolledUpStatus(jobHistory.id)).toEqual({
        project: JobStatus.CANCELLED,
        list: JobStatus.CANCELLED,
      });
    });

    it('reads a run cancelled between two steps as cancelled', async () => {
      const runId = await runBetweenSteps({
        port_scan: { run: 'naabu' },
        http_probe: { run: 'httpx', needs: ['port_scan'] },
      });

      await app.app
        .get(JobsRegistryService)
        .cancelJobHistory(workspaceId, runId);

      const jobs = await dataSource
        .getRepository(Job)
        .findBy({ jobHistory: { id: runId } });
      expect(jobs.map((job) => job.status)).toEqual([JobStatus.COMPLETED]);
      expect(await rolledUpStatus(runId)).toEqual({
        project: JobStatus.CANCELLED,
        list: JobStatus.CANCELLED,
      });
    });

    it('leaves a run with nothing left to stop for the engine to complete', async () => {
      const runId = await runBetweenSteps({ port_scan: { run: 'naabu' } });
      const history = dataSource.getRepository(JobHistory);
      const emit = jest.spyOn(app.app.get(EventEmitter2), 'emit');
      const ended = () =>
        emit.mock.calls.filter(([name]) => name === EventTriggerType.WORKFLOW_END);
      const cancel = () =>
        app.app.get(JobsRegistryService).cancelJobHistory(workspaceId, runId);

      try {
        await expect(cancel()).resolves.toEqual({
          message: RUN_ALREADY_FINISHED_MESSAGE,
        });
        await expect(history.findOneByOrFail({ id: runId })).resolves.toMatchObject(
          { isCompleted: false, steps: { port_scan: { status: 'dispatched' } } },
        );

        // The pass the last job's completion would run next.
        await app.app.get(WorkflowRunnerService).advanceRun(runId);

        await expect(history.findOneByOrFail({ id: runId })).resolves.toMatchObject(
          { isCompleted: true, steps: { port_scan: { status: 'done' } } },
        );
        expect(ended()).toHaveLength(1);
        await expect(cancel()).resolves.toEqual({
          message: RUN_ALREADY_FINISHED_MESSAGE,
        });
      } finally {
        emit.mockRestore();
      }

      expect(await rolledUpStatus(runId)).toEqual({
        project: JobStatus.COMPLETED,
        list: JobStatus.COMPLETED,
      });
    });
  });

  describe('claim with upstream proxies (#887)', () => {
    // A second workspace with an enabled proxy; the outer one has none.
    let proxyWorkspaceId: string;
    let proxyTargetId: string;
    let proxyAsset: Asset;
    let connectorTool: Tool;

    beforeAll(async () => {
      const { workspace } = await createUserWithWorkspace(app.server, 'proxy');
      proxyWorkspaceId = workspace.id;
      const domain = `e2e-proxy-${Date.now()}.example.com`;
      const target = await dataSource.getRepository(Target).save({
        value: domain,
        type: TargetType.DOMAIN,
        source: TargetSource.MANUAL,
        workspaceId: proxyWorkspaceId,
        lastDiscoveredAt: new Date(),
        reScanCount: 0,
      });
      proxyTargetId = target.id;
      proxyAsset = await dataSource.getRepository(Asset).save({
        value: domain,
        targetId: proxyTargetId,
        isPrimary: true,
        isEnabled: true,
      });
      await dataSource.getRepository(WorkspaceProxy).save({
        workspaceId: proxyWorkspaceId,
        name: 'e2e-proxy',
        protocol: ProxyProtocol.HTTP,
        host: 'proxy.example.com',
        port: 8080,
        enabled: true,
      });
      // ToolSyncService wrote every manifest connector into `tools` at boot.
      const proxiedSlugs = app.app
        .get(ConnectorRegistryService)
        .getAllConnectors()
        .filter((connector) => connector.image && connector.egress !== 'direct')
        .map((connector) => connector.slug);
      connectorTool = await dataSource
        .getRepository(Tool)
        .findOneByOrFail({ name: In(proxiedSlugs) });
    });

    afterAll(async () => {
      // Cascades to the asset and its jobs.
      if (proxyTargetId) {
        await dataSource.getRepository(Target).delete({ id: proxyTargetId });
      }
      if (proxyWorkspaceId) {
        await dataSource
          .getRepository(WorkerInstance)
          .delete({ workspaceId: proxyWorkspaceId });
        await dataSource
          .getRepository(WorkspaceProxy)
          .delete({ workspaceId: proxyWorkspaceId });
      }
    });

    afterEach(async () => {
      if (proxyAsset) {
        await dataSource
          .getRepository(Job)
          .delete({ asset: { id: proxyAsset.id } });
      }
    });

    /** A node-mode BUILT_IN worker that cannot route upstream (the default). */
    function incapableWorker(wsId: string): Promise<WorkerInstance> {
      return dataSource.getRepository(WorkerInstance).save({
        token: randomUUID(),
        name: 'e2e-proxy-worker',
        type: WorkerType.BUILT_IN,
        scope: WorkerScope.WORKSPACE,
        workspaceId: wsId,
        runMode: 'node',
        lastSeenAt: new Date(),
      });
    }

    async function pendingJob(
      onAsset: Asset,
      tool: Tool,
      command: string | null,
    ): Promise<string> {
      const id = randomUUID();
      await dataSource.getRepository(Job).insert({
        id,
        jobName: tool.name,
        status: JobStatus.PENDING,
        category: tool.categories?.[0]?.name ?? 'subdomains',
        command,
        priority: 4,
        asset: { id: onAsset.id },
        tool: { id: tool.id },
      } as never);
      return id;
    }

    const claim = (workerId: string, allowUpstream?: boolean) =>
      app.app
        .get(JobDispatchService)
        .getNextJobs(
          workerId,
          10,
          allowUpstream === undefined ? {} : { allowUpstream },
        )
        .then((jobs) => jobs.map((job) => job.id).sort());

    it('an incapable worker claims a built-in job of the proxy workspace', async () => {
      const worker = await incapableWorker(proxyWorkspaceId);
      const builtIn = await pendingJob(
        proxyAsset,
        builtInTool,
        'host-probe {{value}}',
      );

      expect(await claim(worker.id)).toEqual([builtIn]);
    });

    it('an incapable worker leaves a supported connector job of the proxy workspace pending', async () => {
      const worker = await incapableWorker(proxyWorkspaceId);
      const connectorJob = await pendingJob(proxyAsset, connectorTool, null);

      expect(await claim(worker.id)).toEqual([]);
      expect(
        (await dataSource.getRepository(Job).findOneByOrFail({ id: connectorJob }))
          .status,
      ).toBe(JobStatus.PENDING);
    });

    it('an incapable worker still claims jobs of a workspace without proxies', async () => {
      const worker = await incapableWorker(workspaceId);
      const builtIn = await pendingJob(asset, builtInTool, 'host-probe {{value}}');
      const connectorJob = await pendingJob(asset, connectorTool, null);

      expect(await claim(worker.id)).toEqual([builtIn, connectorJob].sort());
    });

    it('allowUpstream: false claims nothing of the proxy workspace', async () => {
      const worker = await incapableWorker(proxyWorkspaceId);
      await pendingJob(proxyAsset, builtInTool, 'host-probe {{value}}');
      await pendingJob(proxyAsset, connectorTool, null);

      expect(await claim(worker.id, false)).toEqual([]);
    });
  });

  describe('claim of screenshot connector jobs', () => {
    let screenshotTool: Tool;

    beforeAll(async () => {
      // ToolSyncService wrote the preinstalled obscura connector (once
      // `screenshot`) at boot.
      screenshotTool = await dataSource
        .getRepository(Tool)
        .findOneByOrFail({ name: 'obscura', type: WorkerType.CONNECTOR });
    });

    /** A node-mode worker of the outer workspace (no upstream proxies). */
    function nodeWorker(singleDataFromFindings: boolean): Promise<WorkerInstance> {
      return dataSource.getRepository(WorkerInstance).save({
        token: randomUUID(),
        name: 'e2e-screenshot-worker',
        type: WorkerType.BUILT_IN,
        scope: WorkerScope.WORKSPACE,
        workspaceId,
        runMode: 'node',
        structuredConnectorData: true,
        singleDataFromFindings,
        lastSeenAt: new Date(),
      });
    }

    async function pendingScreenshotJob(): Promise<string> {
      const id = randomUUID();
      await dataSource.getRepository(Job).insert({
        id,
        jobName: screenshotTool.name,
        status: JobStatus.PENDING,
        category: ToolCategory.SCREENSHOT,
        command: null,
        priority: 4,
        asset: { id: asset.id },
        tool: { id: screenshotTool.id },
        inputs: { target: `https://${asset.value}` },
      } as never);
      return id;
    }

    const claim = (workerId: string) =>
      app.app
        .get(JobDispatchService)
        .getNextJobs(workerId, 10)
        .then((jobs) => jobs.map((job) => job.id));

    // A worker that reads only Result.data would complete it without the image.
    it('a worker without single data from findings leaves it pending', async () => {
      const worker = await nodeWorker(false);
      const job = await pendingScreenshotJob();

      expect(await claim(worker.id)).toEqual([]);
      expect(
        (await dataSource.getRepository(Job).findOneByOrFail({ id: job })).status,
      ).toBe(JobStatus.PENDING);
    });

    it('a worker with it claims the job', async () => {
      const worker = await nodeWorker(true);
      const job = await pendingScreenshotJob();

      expect(await claim(worker.id)).toEqual([job]);
    });
  });

  describe('runs no worker claims (#936)', () => {
    const cleanup: { workflowIds: string[]; targetIds: string[] } = {
      workflowIds: [],
      targetIds: [],
    };

    afterAll(async () => {
      for (const id of cleanup.workflowIds) {
        // Cascades to its runs and their jobs.
        await dataSource.getRepository(Workflow).delete({ id });
      }
      for (const id of cleanup.targetIds) {
        await dataSource.getRepository(Target).delete({ id });
      }
    });

    /** A scheduled one-step run of a fresh target, its job left pending. */
    async function startScheduledRun() {
      const domain = `e2e-unclaimed-${randomUUID()}.example.com`;
      const target = await dataSource.getRepository(Target).save({
        value: domain,
        type: TargetType.DOMAIN,
        source: TargetSource.MANUAL,
        workspaceId,
        lastDiscoveredAt: new Date(),
        reScanCount: 0,
      });
      cleanup.targetIds.push(target.id);
      await dataSource.getRepository(Asset).save({
        value: domain,
        targetId: target.id,
        isPrimary: true,
        isEnabled: true,
      });
      const workflow = await dataSource.getRepository(Workflow).save({
        name: 'e2e unclaimed',
        filePath: `e2e-unclaimed-${randomUUID()}.yaml`,
        workspace: { id: workspaceId },
        content: {
          name: 'e2e unclaimed',
          on: { target: [] },
          jobs: { port_scan: { run: 'naabu' } },
        },
      } as unknown as Workflow);
      cleanup.workflowIds.push(workflow.id);
      const { jobHistory } = await app.app.get(WorkflowRunnerService).startRun({
        workflow,
        workspaceId,
        jobName: 'e2e-unclaimed',
        jobRunType: JobRunType.SCHEDULED,
        targetIds: [target.id],
      });
      return { runId: jobHistory!.id, targetId: target.id, workflowId: workflow.id };
    }

    /** Moves every job of the run back in time, as if it had waited a day. */
    async function ageRun(runId: string): Promise<void> {
      await dataSource.query(
        `UPDATE jobs
            SET "createdAt" = now() - interval '1 day',
                "updatedAt" = now() - interval '1 day'
          WHERE "jobHistoryId" = $1`,
        [runId],
      );
    }

    it('finds the unfinished run of the same workflow and target only', async () => {
      const { runId, targetId: runTargetId, workflowId } =
        await startScheduledRun();
      const runner = app.app.get(WorkflowRunnerService);

      await expect(
        runner.findUnfinishedRun({ workflowId, targetId: runTargetId }),
      ).resolves.toBe(runId);
      await expect(
        runner.findUnfinishedRun({ workflowId, targetId: randomUUID() }),
      ).resolves.toBeNull();
    });

    it('cancels the pending jobs of an idle run and completes the run', async () => {
      const { runId, targetId: runTargetId, workflowId } =
        await startScheduledRun();
      await ageRun(runId);

      await app.app.get(JobPendingExpiryService).expirePendingJobs();

      const jobs = await dataSource.getRepository(Job).find({
        where: { jobHistory: { id: runId } },
        relations: { errorLogs: true },
      });
      expect(jobs.length).toBeGreaterThan(0);
      for (const job of jobs) {
        expect(job.status).toBe(JobStatus.CANCELLED);
        expect(job.errorLogs.map((log) => log.logMessage)).toEqual([
          JOB_PENDING_EXPIRY_REASON,
        ]);
      }
      const run = await dataSource
        .getRepository(JobHistory)
        .findOneByOrFail({ id: runId });
      expect(run.isCompleted).toBe(true);
      // The schedule is free again.
      await expect(
        app.app
          .get(WorkflowRunnerService)
          .findUnfinishedRun({ workflowId, targetId: runTargetId }),
      ).resolves.toBeNull();
    });

    it('leaves a pending job younger than the threshold alone', async () => {
      const { runId } = await startScheduledRun();

      await app.app.get(JobPendingExpiryService).expirePendingJobs();

      const statuses = await dataSource.getRepository(Job).find({
        where: { jobHistory: { id: runId } },
      });
      expect(statuses.map((job) => job.status)).toEqual(
        statuses.map(() => JobStatus.PENDING),
      );
    });
  });
});
