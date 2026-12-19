import { Asset } from '@/modules/assets/entities/assets.entity';
import { JobStatus } from '@/common/enums/enum';
import { JobHistory } from '@/modules/jobs-registry/entities/job-history.entity';
import { Job } from '@/modules/jobs-registry/entities/job.entity';
import { JobHistoryQueryService } from '@/modules/jobs-registry/job-history-query.service';
import { WorkflowRunnerService } from '@/modules/jobs-registry/workflow-runner.service';
import {
  Target,
  TargetSource,
  TargetType,
} from '@/modules/targets/entities/target.entity';
import { Workflow } from '@/modules/workflows/entities/workflow.entity';
import { TriggerWorkflowService } from '@/modules/workflows/trigger-workflow.service';
import { WorkflowsService } from '@/modules/workflows/workflows.service';
import type { DataSource } from 'typeorm';
import { closeTestApp, createTestApp } from './helpers/app';
import { createUserWithWorkspace } from './helpers/workspace';
import { removeConnectorWorkers, seedConnectorWorker } from './helpers/workers';

/**
 * End-to-end proof of the `needs` DAG engine against the real database.
 *
 * The domain_discovery template is a 4-step chain, so a single trigger must
 * start ONLY the subdomain step and leave the rest waiting — then each
 * simulated job completion must advance exactly one step, and the run must
 * finish by itself once a step fans out to zero jobs (no live services in this
 * fixture) instead of stalling.
 */
describe('Workflow DAG run (e2e)', () => {
  jest.setTimeout(60_000);

  let app: Awaited<ReturnType<typeof createTestApp>>;
  let dataSource: DataSource;
  let trigger: TriggerWorkflowService;
  let runner: WorkflowRunnerService;
  let workspaceId: string;
  let targetId: string;
  let assetId: string;
  let historyId: string | undefined;
  let legacyWorkflowId: string | undefined;

  const domain = `e2e-dag-${Date.now()}.example.com`;

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.dataSource;
    trigger = app.app.get(TriggerWorkflowService);
    runner = app.app.get(WorkflowRunnerService);

    // A real HTTP workspace instead of `SELECT id FROM workspaces LIMIT 1` —
    // the old shape assumed a pre-seeded row and broke on an empty database.
    const { workspace } = await createUserWithWorkspace(app.server, 'dag');
    workspaceId = workspace.id;
    // subfinder, httpx and naabu are connectors: their jobs need a node worker.
    await seedConnectorWorker(dataSource, workspaceId);

    // The template service rewrites the workflow content on boot, so this also
    // proves the new `needs` chain reaches the database.
    const target = await dataSource.getRepository(Target).save({
      value: domain,
      type: TargetType.DOMAIN,
      source: TargetSource.MANUAL,
      workspaceId,
      lastDiscoveredAt: new Date(),
      reScanCount: 0,
    });
    targetId = target.id;

    await dataSource.getRepository(Asset).save({
      value: domain,
      targetId,
      isPrimary: true,
      isEnabled: true,
    });
    const primaryAsset = await dataSource
      .getRepository(Asset)
      .findOneOrFail({ where: { targetId, isPrimary: true } });
    assetId = primaryAsset.id;
  });

  afterAll(async () => {
    if (workspaceId) {
      await removeConnectorWorkers(dataSource, workspaceId);
    }
    if (historyId) {
      await dataSource.getRepository(JobHistory).delete({ id: historyId });
    }
    if (legacyWorkflowId) {
      await dataSource.getRepository(Workflow).delete({ id: legacyWorkflowId });
    }
    if (targetId) {
      await dataSource.getRepository(Target).delete({ id: targetId });
    }
    await closeTestApp(app?.app);
  });

  it('runs a needs chain step by step and finishes when a step has no inputs', async () => {
    const workflow = await dataSource.getRepository(Workflow).findOne({
      where: { filePath: 'domain_discovery.yaml', workspace: { id: workspaceId } },
    });
    expect(workflow).toBeTruthy();
    // The jobs map is keyed by job id; `needs` references those ids.
    expect(workflow!.content.jobs).toEqual({
      scan_subdomain: { name: 'Scan Subdomain', run: 'subfinder' },
      port_scan: {
        name: 'Port Scan',
        run: 'naabu',
        needs: ['scan_subdomain'],
      },
      http_probe: {
        name: 'HTTP Probe',
        run: 'httpx',
        needs: ['port_scan'],
      },
      take_screenshot: {
        name: 'Take Screenshot',
        run: 'screenshot',
        needs: ['http_probe'],
      },
    });

    const target = await dataSource
      .getRepository(Target)
      .findOneByOrFail({ id: targetId });

    const result = await trigger.trigger('target.domain.create', target);
    expect(result).toEqual({ workflowId: workflow!.id, success: true });

    const history = await dataSource.getRepository(JobHistory).findOneOrFail({
      where: { workflow: { id: workflow!.id } },
      order: { createdAt: 'DESC' },
      relations: { jobs: { tool: true } },
    });
    historyId = history.id;

    // Only the root job ran; the chain is waiting on `needs`.
    expect(history.steps).toMatchObject({
      scan_subdomain: { status: 'dispatched', jobs: 1 },
      port_scan: { status: 'pending' },
      http_probe: { status: 'pending' },
      take_screenshot: { status: 'pending' },
    });
    expect(history.jobs).toHaveLength(1);
    expect(history.jobs![0].tool.name).toBe('subfinder');
    expect(history.isCompleted).toBe(false);

    // Dependency order, not jsonb key order: the stored map was re-sorted by
    // Postgres, so the run detail must derive its order from `needs`.
    const detail = await app.app
      .get(JobHistoryQueryService)
      .getJobHistoryDetail(workspaceId, history.id);
    expect(detail.steps?.map((step) => step.id)).toEqual([
      'scan_subdomain',
      'port_scan',
      'http_probe',
      'take_screenshot',
    ]);

    // ── subfinder done → naabu dispatched ────────────────────────────────
    await completeJob(history.jobs![0]);
    let current = await reloadHistory(history.id);
    expect(current.steps).toMatchObject({
      scan_subdomain: { status: 'done' },
      port_scan: { status: 'dispatched', jobs: 1 },
      http_probe: { status: 'pending' },
    });
    expect(jobTools(current)).toEqual(['naabu', 'subfinder']);
    expect(current.isCompleted).toBe(false);

    // ── naabu done → httpx has no live services: skipped, and the chain
    //    continues to screenshot, which also has no inputs ───────────────
    await completeJob(jobForTool(current, 'naabu'));
    current = await reloadHistory(history.id);

    expect(current.steps).toMatchObject({
      port_scan: { status: 'done' },
      http_probe: { status: 'skipped', reason: 'no-inputs' },
      take_screenshot: { status: 'skipped', reason: 'no-inputs' },
    });
    // Every step is terminal and no job is left, so the run closed itself.
    expect(current.isCompleted).toBe(true);
  });

  // Asset groups created before the jobs-map switch still store `jobs` as an
  // array. Such a workflow must keep running: the ids are derived from the old
  // display names and, since no job declares `needs`, every job is a root and
  // is dispatched in parallel on the same run.
  it('runs a legacy array workflow as parallel roots', async () => {
    const legacyWorkflow = await dataSource.getRepository(Workflow).save({
      name: 'Legacy Pipeline',
      filePath: `e2e-legacy-${Date.now()}.yaml`,
      workspace: { id: workspaceId },
      content: {
        on: { target: [], schedule: '0 0 * * *' },
        name: 'Legacy Pipeline',
        jobs: [
          { name: 'Scan Subdomain', run: 'subfinder' },
          { name: 'Port Scan', run: 'naabu' },
        ],
      },
    } as unknown as Workflow);
    legacyWorkflowId = legacyWorkflow.id;

    const { jobHistory, dispatched } = await runner.startRun({
      workflow: legacyWorkflow,
      workspaceId,
      jobName: 'legacy-pipeline',
      assetIds: [assetId],
    });

    expect(jobHistory).toBeTruthy();
    const history = await reloadHistory(jobHistory!.id);
    expect(dispatched).toBe(2);
    expect(history.steps).toMatchObject({
      'Scan Subdomain': { status: 'dispatched', jobs: 1 },
      'Port Scan': { status: 'dispatched', jobs: 1 },
    });
    expect(jobTools(history)).toEqual(['naabu', 'subfinder']);

    // Updating that legacy workflow through the API converts the stored content
    // to the canonical map shape — the database converges without a migration.
    await app.app
      .get(WorkflowsService)
      .updateWorkflow(
        legacyWorkflow.id,
        { content: legacyWorkflow.content },
        { id: workspaceId },
      );

    const stored = await dataSource
      .getRepository(Workflow)
      .findOneByOrFail({ id: legacyWorkflow.id });
    expect(stored.content.jobs).toEqual({
      'Scan Subdomain': { run: 'subfinder' },
      'Port Scan': { run: 'naabu' },
    });
  });

  async function completeJob(job: Job): Promise<void> {
    await dataSource
      .getRepository(Job)
      .update(
        { id: job.id },
        { status: JobStatus.COMPLETED, completedAt: new Date() },
      );
    // The job-result processor hands the engine a job with its `jobHistory`
    // relation loaded; the graph only reads the run id from it, so mirror that.
    await runner.onJobTerminal({
      ...job,
      jobHistory: { id: historyId },
    } as unknown as Job);
  }

  async function reloadHistory(id: string): Promise<JobHistory> {
    return dataSource.getRepository(JobHistory).findOneOrFail({
      where: { id },
      relations: { jobs: { tool: true } },
    });
  }

  function jobTools(history: JobHistory): string[] {
    return (history.jobs ?? []).map((job) => job.tool.name).sort();
  }

  function jobForTool(history: JobHistory, toolName: string): Job {
    const job = (history.jobs ?? []).find((entry) => entry.tool.name === toolName);
    if (!job) throw new Error(`No job for tool ${toolName}`);
    return job;
  }
});
