import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

import type { Queue } from 'bullmq';
import type { DataSource, Repository } from 'typeorm';
import { TargetType } from '@/common/enums/enum';
import type { VulnerabilityAnalyzerRegistry } from './vulnerability-analyzer';
import type { JobsRegistryService } from '../jobs-registry/jobs-registry.service';
import type { WorkflowRunnerService } from '../jobs-registry/workflow-runner.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { Target } from '../targets/entities/target.entity';
import type { ToolsService } from '../tools/tools.service';
import type { WorkflowsService } from '../workflows/workflows.service';
import type { VulnerabilityDismissal } from './entities/vulnerability-dismissal.entity';
import type { Vulnerability } from './entities/vulnerability.entity';
import { VulnerabilitiesService } from './vulnerabilities.service';
import { NotFoundError } from '@/common/errors/domain.errors';
import { containsLikePattern } from '@/common/utils/like-pattern.util';
import type { GetVulnerabilitiesQueryDto } from './dto/get-vulnerability.dto';
import {
  VulnerabilityStatus,
  vulnerabilityStatusCondition,
} from './vulnerability-status';

jest.mock('@/common/utils/statement-timeout', () => ({
  // The real wrapper needs a connection; its own spec and the e2e cover it.
  withStatementTimeout: (_dataSource: unknown, run: (runner: unknown) => unknown) => run({}),
}));

describe('VulnerabilitiesService', () => {
  let service: VulnerabilitiesService;
  let mockJobRegistryService: { createNewJob: jest.Mock };
  let mockWorkflowRepository: { findOne: jest.Mock };
  let mockToolsService: { getToolByNames: jest.Mock };
  let mockTargetRepository: { find: jest.Mock };
  let mockWorkflowRunnerService: { startRun: jest.Mock };

  beforeEach(() => {
    mockJobRegistryService = { createNewJob: jest.fn() };
    mockToolsService = { getToolByNames: jest.fn() };
    mockWorkflowRepository = { findOne: jest.fn() };
    mockTargetRepository = {
      find: jest
        .fn()
        .mockResolvedValue([
          { id: 'target-1', type: TargetType.DOMAIN, value: 'example.com' },
        ]),
    };
    mockWorkflowRunnerService = { startRun: jest.fn() };

    service = new VulnerabilitiesService(
      {} as Repository<Vulnerability>,
      {} as Repository<VulnerabilityDismissal>,
      {} as Queue,
      mockJobRegistryService as unknown as JobsRegistryService,
      mockToolsService as unknown as ToolsService,
      { workflowRepository: mockWorkflowRepository } as unknown as WorkflowsService,
      {} as VulnerabilityAnalyzerRegistry,
      {} as NotificationsService,
      mockTargetRepository as unknown as Repository<Target>,
      mockWorkflowRunnerService as unknown as WorkflowRunnerService,
      {} as DataSource,
    );
  });

  it('scan forwards inline config from the workflow first job to createNewJob', async () => {
    const config = { severity: ['critical', 'high'] };
    mockToolsService.getToolByNames.mockResolvedValue([
      { name: 'nuclei', priority: 4 },
    ]);
    mockWorkflowRepository.findOne.mockResolvedValue({
      id: 'workflow-1',
      content: {
        jobs: { vuls_scan: { name: 'Vuls Scan', run: 'nuclei', config } },
      },
    });

    await service.scan(['target-1'], 'ws-1');

    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledTimes(1);
    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        targetIds: ['target-1'],
        workspaceId: 'ws-1',
      }),
    );
  });

  it('scan forwards undefined config when the workflow first job has none', async () => {
    mockToolsService.getToolByNames.mockResolvedValue([
      { name: 'nuclei', priority: 4 },
    ]);
    mockWorkflowRepository.findOne.mockResolvedValue({
      id: 'workflow-1',
      content: {
        jobs: { vuls_scan: { name: 'Vuls Scan', run: 'nuclei' } },
      },
    });

    await service.scan(['target-1'], 'ws-1');

    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledWith(
      expect.objectContaining({
        config: undefined,
        configProfileId: undefined,
      }),
    );
  });

  it('scan forwards the first job category', async () => {
    mockToolsService.getToolByNames.mockResolvedValue([{ name: 'nuclei', priority: 4 }]);
    mockWorkflowRepository.findOne.mockResolvedValue({
      id: 'workflow-1',
      content: {
        jobs: { vuls_scan: { run: 'nuclei', category: 'vulnerabilities' } },
      },
    });

    await service.scan(['target-1'], 'ws-1');

    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'vulnerabilities' }),
    );
  });

  it('scan forwards the first job input, as a workflow run would', async () => {
    mockToolsService.getToolByNames.mockResolvedValue([{ name: 'nuclei', priority: 4 }]);
    mockWorkflowRepository.findOne.mockResolvedValue({
      id: 'workflow-1',
      content: { jobs: { vuls_scan: { run: 'nuclei', input: ['web', 'host'] } } },
    });

    await service.scan(['target-1'], 'ws-1');

    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledWith(
      expect.objectContaining({ input: ['web', 'host'] }),
    );
  });

  it('scan leaves the input to the tool when the step sets none', async () => {
    mockToolsService.getToolByNames.mockResolvedValue([{ name: 'nuclei', priority: 4 }]);
    mockWorkflowRepository.findOne.mockResolvedValue({
      id: 'workflow-1',
      content: { jobs: { vuls_scan: { run: 'nuclei' } } },
    });

    await service.scan(['target-1'], 'ws-1');

    // An empty list means "the tool's own inputs" (resolveStepInputs).
    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledWith(
      expect.objectContaining({ input: [] }),
    );
  });

  it('scan sends host targets to nuclei and Git orgs to the repository_scan workflow', async () => {
    mockTargetRepository.find.mockResolvedValue([
      { id: 'domain-1', type: TargetType.DOMAIN, value: 'example.com' },
      { id: 'cidr-1', type: TargetType.CIDR, value: '10.0.0.0/24' },
      { id: 'ip-1', type: TargetType.IP, value: '10.0.0.1' },
      { id: 'org-1', type: TargetType.GIT_ORG, value: 'github.com/acme' },
    ]);
    mockToolsService.getToolByNames.mockResolvedValue([{ name: 'nuclei', priority: 4 }]);
    const hostWorkflow = {
      id: 'workflow-host',
      content: { jobs: { vuls_scan: { run: 'nuclei' } } },
    };
    const repositoryWorkflow = {
      id: 'workflow-repo',
      name: 'repository_scan',
      content: { jobs: { secret_scan: { run: 'gitleaks' } } },
    };
    mockWorkflowRepository.findOne.mockImplementation(
      ({ where }: { where: { filePath: string } }) =>
        where.filePath === 'repository_scan.yaml'
          ? repositoryWorkflow
          : hostWorkflow,
    );

    await service.scan(['domain-1', 'cidr-1', 'ip-1', 'org-1'], 'ws-1');

    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledTimes(1);
    expect(mockJobRegistryService.createNewJob).toHaveBeenCalledWith(
      expect.objectContaining({
        workflow: hostWorkflow,
        targetIds: ['domain-1', 'cidr-1', 'ip-1'],
      }),
    );
    expect(mockWorkflowRunnerService.startRun).toHaveBeenCalledTimes(1);
    expect(mockWorkflowRunnerService.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workflow: repositoryWorkflow,
        workspaceId: 'ws-1',
        jobName: 'repository_scan - github.com/acme',
        targetIds: ['org-1'],
      }),
    );
  });

  it('scan of only Git orgs never starts nuclei', async () => {
    mockTargetRepository.find.mockResolvedValue([
      { id: 'org-1', type: TargetType.GIT_ORG, value: 'github.com/acme' },
    ]);
    mockWorkflowRepository.findOne.mockResolvedValue({
      id: 'workflow-repo',
      name: 'repository_scan',
      content: { jobs: {} },
    });

    await service.scan(['org-1'], 'ws-1');

    expect(mockWorkflowRepository.findOne).toHaveBeenCalledTimes(1);
    expect(mockWorkflowRepository.findOne).toHaveBeenCalledWith({
      where: { workspace: { id: 'ws-1' }, filePath: 'repository_scan.yaml' },
    });
    expect(mockToolsService.getToolByNames).not.toHaveBeenCalled();
    expect(mockJobRegistryService.createNewJob).not.toHaveBeenCalled();
  });

  it('scan dispatches nothing when a required workflow is missing', async () => {
    mockTargetRepository.find.mockResolvedValue([
      { id: 'domain-1', type: TargetType.DOMAIN, value: 'example.com' },
      { id: 'org-1', type: TargetType.GIT_ORG, value: 'github.com/acme' },
    ]);
    mockWorkflowRepository.findOne.mockImplementation(
      ({ where }: { where: { filePath: string } }) =>
        where.filePath === 'repository_scan.yaml'
          ? null
          : { id: 'workflow-host', content: { jobs: {} } },
    );

    await expect(service.scan(['domain-1', 'org-1'], 'ws-1')).rejects.toThrow(NotFoundError,
    );
    expect(mockJobRegistryService.createNewJob).not.toHaveBeenCalled();
    expect(mockWorkflowRunnerService.startRun).not.toHaveBeenCalled();
  });

  it('scan rejects when none of the targets belong to the workspace', async () => {
    mockTargetRepository.find.mockResolvedValue([]);

    await expect(service.scan(['other-ws-target'], 'ws-1')).rejects.toThrow(NotFoundError,
    );
    expect(mockWorkflowRepository.findOne).not.toHaveBeenCalled();
  });

  it('shipped vulnerability_scan_basic template scans ALL severities', () => {
    const templatePath = path.join(
      __dirname,
      '..',
      'workflows',
      'templates',
      'vulnerability_scan_basic.yaml',
    );
    const doc = yaml.load(fs.readFileSync(templatePath, 'utf8')) as {
      jobs: Record<string, { run: string; config?: { severity?: string[] } }>;
    };

    const job = Object.values(doc.jobs).find((j) => j.run === 'nuclei');
    expect(job).toBeDefined();
    // Full-coverage scan: nuclei must not skip any severity band.
    expect(new Set(job!.config?.severity)).toEqual(
      new Set(['info', 'low', 'medium', 'high', 'critical']),
    );
  });

  it('shipped vulnerability_scan_basic template scans every live web service, else the host', () => {
    const templatePath = path.join(
      __dirname,
      '..',
      'workflows',
      'templates',
      'vulnerability_scan_basic.yaml',
    );
    const doc = yaml.load(fs.readFileSync(templatePath, 'utf8')) as {
      jobs: Record<string, { run: string; input?: string[] }>;
    };

    const job = Object.values(doc.jobs).find((j) => j.run === 'nuclei');
    // nuclei takes [host, web] on its own; the scan prefers the URL httpx
    // probed, so https and non-standard ports are scanned too.
    expect(job?.input).toEqual(['web', 'host']);
  });

  it('shipped vulnerability_scan_basic template matches the connector defaults (interactsh on, no redirects)', () => {
    const templatePath = path.join(
      __dirname,
      '..',
      'workflows',
      'templates',
      'vulnerability_scan_basic.yaml',
    );
    const doc = yaml.load(fs.readFileSync(templatePath, 'utf8')) as {
      jobs: Record<
        string,
        {
          run: string;
          config?: { interactsh?: boolean; followRedirects?: boolean };
        }
      >;
    };

    const job = Object.values(doc.jobs).find((j) => j.run === 'nuclei');
    expect(job).toBeDefined();
    // OOB/blind detection stays on; redirects stay off (following them floods
    // honeypot/echo targets with false positives).
    expect(job!.config?.interactsh).toBe(true);
    expect(job!.config?.followRedirects).toBe(false);
  });
});

describe('VulnerabilitiesService.getVulnerabilities list query', () => {
  let service: VulnerabilitiesService;
  let andWhere: jest.Mock;

  // The legacy `all` status: the base every filter-driven list keeps.
  const APPROVED_BASE = vulnerabilityStatusCondition(VulnerabilityStatus.ALL, 'vulnerabilities');

  beforeEach(() => {
    andWhere = jest.fn().mockReturnThis();
    const qb: Record<string, jest.Mock> = {
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere,
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      setQueryRunner: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    const repo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    service = new VulnerabilitiesService(
      repo as unknown as Repository<Vulnerability>,
      {} as Repository<VulnerabilityDismissal>,
      {} as Queue,
      {} as JobsRegistryService,
      {} as ToolsService,
      {} as WorkflowsService,
      {} as VulnerabilityAnalyzerRegistry,
      {} as NotificationsService,
      {} as Repository<Target>,
      {} as WorkflowRunnerService,
      {} as DataSource,
    );
  });

  const list = (query: Partial<GetVulnerabilitiesQueryDto>) =>
    service.getVulnerabilities(
      { page: 1, limit: 10, sortBy: 'severity', status: VulnerabilityStatus.OPEN, ...query },
      'ws-1',
    );
  const predicates = () => andWhere.mock.calls.map(([sql]) => String(sql));
  const filterOf = (...items: unknown[]) => ({ logic: 'and', items }) as never;

  it('applies the legacy status (default open) when the filter has no status condition', async () => {
    await list({ filter: filterOf({ field: 'severity', op: 'eq', value: 'high' }) });
    expect(predicates().some((s) => s.includes("detectionStatus\" IN ('new', 'active', 'resurfaced')"))).toBe(true);
  });

  it('applies the legacy status when there is no filter at all', async () => {
    await list({ status: VulnerabilityStatus.FIXED });
    expect(predicates().some((s) => s.includes("detectionStatus\" = 'fixed'"))).toBe(true);
  });

  it('drops the default open status when the filter has a status condition (only the approved base stays)', async () => {
    await list({ filter: filterOf({ field: 'status', op: 'eq', value: 'fixed' }) });
    const sql = predicates();
    expect(sql).toContain(APPROVED_BASE);
    expect(sql.some((s) => s.includes("detectionStatus\" IN ('new', 'active', 'resurfaced')") && !s.includes('= ANY(CAST('))).toBe(false);
  });

  it('a status condition nested in a group also replaces the default', async () => {
    await list({
      filter: filterOf({ logic: 'or', conditions: [{ field: 'status', op: 'eq', value: 'new' }, { field: 'name', op: 'eq', value: 'x' }] }),
    });
    expect(predicates()).toContain(APPROVED_BASE);
  });

  it('even an explicit legacy status is ignored once the filter has a status condition', async () => {
    await list({ status: VulnerabilityStatus.DISMISSED, filter: filterOf({ field: 'status', op: 'neq', value: 'fixed' }) });
    expect(predicates()).toContain(APPROVED_BASE);
    expect(predicates().some((s) => s.includes('vulnerability_dismissals') && !s.includes('= ANY(CAST('))).toBe(false);
  });

  it('a filter selecting pending_review / rejected lifts the approved base so proposals can show', async () => {
    await list({ filter: filterOf({ field: 'status', op: 'in', value: ['pending_review', 'rejected'] }) });
    expect(predicates()).not.toContain(APPROVED_BASE);
    expect(predicates().some((s) => s.includes('= ANY(CAST('))).toBe(true);
  });

  it('a negative review-status condition keeps the approved base (proposals stay hidden)', async () => {
    await list({ filter: filterOf({ field: 'status', op: 'neq', value: 'pending_review' }) });
    expect(predicates()).toContain(APPROVED_BASE);
    await list({ filter: filterOf({ field: 'status', op: 'notIn', value: ['pending_review', 'rejected'] }) });
    expect(predicates().filter((s) => s === APPROVED_BASE)).toHaveLength(2);
  });

  it('an OR root keeps the approved base even with a positive review status (another branch would leak proposals)', async () => {
    await list({
      filter: { logic: 'or', items: [{ field: 'status', op: 'eq', value: 'pending_review' }, { field: 'severity', op: 'eq', value: 'high' }] } as never,
    });
    expect(predicates()).toContain(APPROVED_BASE);
  });

  it('a review status inside a group keeps the approved base', async () => {
    await list({
      filter: filterOf({ logic: 'and', conditions: [{ field: 'status', op: 'eq', value: 'rejected' }, { field: 'severity', op: 'eq', value: 'high' }] }),
    });
    expect(predicates()).toContain(APPROVED_BASE);
  });

  it('a top-level positive review status next to other conditions under an AND root lifts the base', async () => {
    await list({ filter: filterOf({ field: 'severity', op: 'eq', value: 'high' }, { field: 'status', op: 'eq', value: 'pending_review' }) });
    expect(predicates()).not.toContain(APPROVED_BASE);
  });

  it('q is a literal substring match: %, _ and \\ are escaped', async () => {
    await list({ q: '50%_off\\x' });
    const call = andWhere.mock.calls.find(([sql]) => String(sql).includes('ILIKE :q'));
    expect(call?.[1]).toEqual({ q: containsLikePattern('50%_off\\x') });
    expect(call?.[1]).toEqual({ q: '%50\\%\\_off\\\\x%' });
  });

  it('q without metacharacters stays a plain contains match', async () => {
    await list({ q: 'xss' });
    expect(andWhere.mock.calls.find(([sql]) => String(sql).includes('ILIKE :q'))?.[1]).toEqual({ q: '%xss%' });
  });
});
