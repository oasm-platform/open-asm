import { DataKind, JobRunType, TargetType, ToolCategory, WorkerType } from '@/common/enums/enum';
import { categorySpec } from '../tools/tool-categories';

import { Workflow } from '../workflows/entities/workflow.entity';
import { Project } from './entities/project.entity';
import { ProjectWorkflow } from './entities/project-workflow.entity';
import { ProjectWorkflowsService } from './project-workflows.service';
import { InvalidInputError } from '@/common/errors/domain.errors';

const PROJECT_ID = 'p-1';
const WORKSPACE_ID = 'ws-1';

function setup(connectorRegistry: object = { getConnector: jest.fn() }) {
  const projectRepo = {
    findOne: jest.fn().mockResolvedValue({ id: PROJECT_ID, name: 'Acme' }),
  };
  const bindingRepo = {
    findOne: jest.fn(),
    find: jest.fn(),
    create: jest.fn((value: object) => value),
    save: jest.fn((value: object) => Promise.resolve({ id: 'b-new', ...value })),
    delete: jest.fn(),
  };
  const workflowRepo = {
    findOne: jest.fn(),
    find: jest.fn(),
    create: jest.fn((value: object) => value),
    save: jest.fn((value: object) => Promise.resolve({ id: 'w-new', ...value })),
    delete: jest.fn(),
  };
  const manager = {
    getRepository: jest.fn((entity: unknown) =>
      entity === Project
        ? projectRepo
        : entity === ProjectWorkflow
          ? bindingRepo
          : entity === Workflow
            ? workflowRepo
            : undefined,
    ),
    find: jest.fn(),
  };
  const dataSource = { query: jest.fn(), manager };
  const toolsService = {
    getToolByNames: jest.fn().mockResolvedValue([{ name: 'nuclei' }]),
    getProfileToolIds: jest.fn().mockResolvedValue(new Set()),
  };
  const runner = {
    startRun: jest.fn().mockResolvedValue({ jobHistory: { id: 'run-1' } }),
    findUnfinishedRun: jest.fn().mockResolvedValue(null),
  };
  const workflowsService = { updateWorkflow: jest.fn() };
  const service = new ProjectWorkflowsService(
    projectRepo as never,
    bindingRepo as never,
    workflowRepo as never,
    dataSource as never,
    toolsService as never,
    runner as never,
    connectorRegistry as never,
    { getDEK: jest.fn().mockResolvedValue(null) } as never,
    workflowsService as never,
  );
  return {
    service,
    projectRepo,
    bindingRepo,
    workflowRepo,
    dataSource,
    manager,
    runner,
    workflowsService,
  };
}

const binding = {
  id: 'b-1',
  projectId: PROJECT_ID,
  project: { id: PROJECT_ID, name: 'Acme' },
  workflow: {
    id: 'w-1',
    name: 'Vuln scan',
    filePath: `project-${PROJECT_ID}-x.yaml`,
    workspace: { id: WORKSPACE_ID },
    content: { name: 'Vuln scan', jobs: { nuclei: { run: 'nuclei' } } },
  },
} as unknown as ProjectWorkflow;

describe('ProjectWorkflowsService', () => {
  describe('startBindingRun', () => {
    it('runs on the project assets and records the project, binding and trigger', async () => {
      const ctx = setup();
      ctx.dataSource.query.mockResolvedValue([
        { assetId: 'a-1' },
        { assetId: 'a-2' },
      ]);

      const result = await ctx.service.startBindingRun(binding, {
        jobRunType: JobRunType.EVENT,
        triggerId: 't-1',
      });

      expect(ctx.runner.startRun).toHaveBeenCalledWith(
        expect.objectContaining({
          assetIds: ['a-1', 'a-2'],
          jobName: 'Acme',
          jobRunType: JobRunType.EVENT,
          projectId: PROJECT_ID,
          projectWorkflowId: 'b-1',
          triggerId: 't-1',
          workspaceId: WORKSPACE_ID,
        }),
      );
      expect(result).toEqual({ jobHistoryId: 'run-1', assets: 2 });
    });

    it('keeps a selection inside the project', async () => {
      const ctx = setup();
      ctx.dataSource.query.mockResolvedValue([{ assetId: 'a-1' }]);

      await ctx.service.startBindingRun(binding, {
        jobRunType: JobRunType.MANUAL,
        assetIds: ['a-1', 'foreign'],
      });

      expect(ctx.runner.startRun).toHaveBeenCalledWith(
        expect.objectContaining({ assetIds: ['a-1'] }),
      );
    });

    it('refuses a project without assets', async () => {
      const ctx = setup();
      ctx.dataSource.query.mockResolvedValue([]);
      await expect(
        ctx.service.startBindingRun(binding, { jobRunType: JobRunType.MANUAL }),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(ctx.runner.startRun).not.toHaveBeenCalled();
    });

    it('refuses a run whose root tool is not installed', async () => {
      const ctx = setup();
      ctx.dataSource.query.mockResolvedValue([{ assetId: 'a-1' }]);
      (
        ctx.service as unknown as {
          toolsService: { getToolByNames: jest.Mock };
        }
      ).toolsService.getToolByNames.mockResolvedValue([]);
      await expect(
        ctx.service.startBindingRun(binding, { jobRunType: JobRunType.MANUAL }),
      ).rejects.toThrow('Tool "nuclei" is not installed');
    });

    it('checks the root tools against the workflow workspace', async () => {
      const ctx = setup();
      ctx.dataSource.query.mockResolvedValue([{ assetId: 'a-1' }]);
      const { getToolByNames } = (
        ctx.service as unknown as {
          toolsService: { getToolByNames: jest.Mock };
        }
      ).toolsService;

      await ctx.service.startBindingRun(binding, {
        jobRunType: JobRunType.MANUAL,
      });

      expect(getToolByNames).toHaveBeenCalledWith({
        names: ['nuclei'],
        isInstalled: true,
        workspaceId: WORKSPACE_ID,
      });
    });
  });

  describe('buildToolJobs — connector config requirement', () => {
    const httpx = {
      id: 't-1',
      name: 'httpx',
      type: WorkerType.CONNECTOR,
      categories: [
        categorySpec(ToolCategory.HTTP_PROBE, [TargetType.DOMAIN], {
          inputs: [DataKind.SERVICE],
          produces: [DataKind.WEB],
        }),
      ],
    };
    const build = (schema: Record<string, unknown> | null) => {
      const ctx = setup({
        getConnector: jest.fn(),
        getConnectorSchema: jest.fn().mockReturnValue(schema),
        // The rule itself is tested in connector-registry.service.spec.ts.
        requiresConfig: jest.fn().mockReturnValue(
          Array.isArray(schema?.required) && schema.required.length > 0,
        ),
      });
      ctx.manager.find.mockResolvedValue([httpx]);
      return ctx.service.buildToolJobs(WORKSPACE_ID, [{ toolId: 't-1' }]);
    };

    it('accepts a connector without a configSchema and no profile', async () => {
      await expect(build(null)).resolves.toEqual({ httpx: { run: 'httpx' } });
    });

    it('accepts a schema whose fields are all optional', async () => {
      await expect(
        build({ type: 'object', properties: { threads: { type: 'number' } } }),
      ).resolves.toBeDefined();
    });

    it('still requires a profile or inline config for required fields', async () => {
      await expect(
        build({ type: 'object', required: ['apiKey'] }),
      ).rejects.toThrow('requires a configuration profile or inline config');
    });
  });

  describe('buildToolJobs — defaults of a template', () => {
    const nmap = {
      id: 't-1',
      name: 'nmap',
      type: WorkerType.CONNECTOR,
      categories: [ToolCategory.PORTS_SCANNER, ToolCategory.VULNERABILITIES].map(
        (category) =>
          categorySpec(category, [TargetType.DOMAIN], {
            inputs: [DataKind.HOST],
            produces: [DataKind.SERVICE],
          }),
      ),
    };
    const previous = {
      port_scan: { run: 'nmap', defaults: { topPorts: '1000' } },
    };
    const build = (input: object) => {
      const ctx = setup({
        getConnector: jest.fn(),
        requiresConfig: jest.fn().mockReturnValue(false),
      });
      ctx.manager.find.mockResolvedValue([nmap]);
      return ctx.service.buildToolJobs(
        WORKSPACE_ID,
        [{ toolId: 't-1', ...input }],
        ctx.manager as never,
        previous,
      );
    };

    it('keeps them when the pipeline is saved again', async () => {
      await expect(
        build({ category: ToolCategory.PORTS_SCANNER }),
      ).resolves.toMatchObject({ nmap: { defaults: { topPorts: '1000' } } });
    });

    it('keeps them next to the config the user sets', async () => {
      await expect(build({ config: { topPorts: '100' } })).resolves.toEqual({
        nmap: {
          run: 'nmap',
          config: { topPorts: '100' },
          defaults: { topPorts: '1000' },
        },
      });
    });

    it('drops them when the tool now runs in another category', async () => {
      const jobs = await build({ category: ToolCategory.VULNERABILITIES });
      expect(jobs.nmap.defaults).toBeUndefined();
    });
  });

  describe('findUnfinishedRun', () => {
    it('looks up the unfinished run of the binding started by the trigger', async () => {
      const ctx = setup();
      ctx.runner.findUnfinishedRun.mockResolvedValue('run-0');

      const result = await ctx.service.findUnfinishedRun(binding, 't-1');

      expect(ctx.runner.findUnfinishedRun).toHaveBeenCalledWith({
        projectWorkflowId: 'b-1',
        triggerId: 't-1',
      });
      expect(result).toBe('run-0');
    });
  });

  describe('create', () => {
    it.each([
      [{}],
      [{ template: 'a.yaml', copyFromProjectWorkflowId: 'b-2' }],
    ])('needs exactly one source (%j)', async (dto) => {
      const ctx = setup();
      await expect(
        ctx.service.create(PROJECT_ID, WORKSPACE_ID, dto),
      ).rejects.toBeInstanceOf(InvalidInputError);
    });

    it('copies a template into a project-owned workflow without its triggers', async () => {
      const ctx = setup();
      ctx.workflowRepo.findOne.mockResolvedValue({
        name: 'Domain discovery',
        content: {
          name: 'domain_discovery',
          on: { target: ['domain.create'] },
          jobs: {
            scan_subdomain: { run: 'subfinder' },
            port_scan: {
              run: 'naabu',
              needs: ['scan_subdomain'],
              config: { topPorts: '1000' },
            },
          },
        },
      });

      const created = await ctx.service.create(PROJECT_ID, WORKSPACE_ID, {
        template: 'domain_discovery.yaml',
      });

      const saved = ctx.workflowRepo.create.mock.calls[0][0] as {
        filePath: string;
        content: { on?: unknown; jobs: Record<string, unknown> };
        name: string;
      };
      expect(saved.filePath).toMatch(new RegExp(`^project-${PROJECT_ID}-`));
      expect(saved.name).toBe('Domain discovery');
      expect(saved.content.on).toBeUndefined();
      expect(Object.keys(saved.content.jobs)).toEqual([
        'scan_subdomain',
        'port_scan',
      ]);
      // Nobody in the workspace chose it: it stays under the tool's profile.
      expect(saved.content.jobs.port_scan).toEqual({
        run: 'naabu',
        needs: ['scan_subdomain'],
        defaults: { topPorts: '1000' },
      });
      expect(created.projectId).toBe(PROJECT_ID);
    });

    it('copies a project workflow with its config and defaults as they are', async () => {
      const ctx = setup();
      const jobs = {
        port_scan: { run: 'naabu', defaults: { topPorts: '1000' } },
        vulns: { run: 'nuclei', config: { rateLimit: 50 } },
      };
      ctx.bindingRepo.findOne.mockResolvedValue({
        workflow: { name: 'Recon', content: { name: 'Recon', jobs } },
      });

      await ctx.service.create(PROJECT_ID, WORKSPACE_ID, {
        copyFromProjectWorkflowId: 'b-2',
      });

      const saved = ctx.workflowRepo.create.mock.calls[0][0] as {
        content: { jobs: Record<string, unknown> };
      };
      expect(saved.content.jobs).toEqual(jobs);
    });
  });

  describe('update', () => {
    it('keeps the template defaults of each category when the tools are saved again', async () => {
      const ctx = setup({
        getConnector: jest.fn(),
        requiresConfig: jest.fn().mockReturnValue(false),
      });
      ctx.manager.find.mockResolvedValue([
        {
          id: 't-1',
          name: 'nmap',
          type: WorkerType.CONNECTOR,
          categories: [
            categorySpec(ToolCategory.PORTS_SCANNER, [TargetType.DOMAIN], {
              inputs: [DataKind.HOST],
              produces: [DataKind.SERVICE],
            }),
            categorySpec(ToolCategory.VULNERABILITIES, [TargetType.DOMAIN], {
              inputs: [DataKind.HOST],
              produces: [],
            }),
          ],
        },
      ]);
      ctx.bindingRepo.findOne.mockResolvedValue({
        ...binding,
        workflow: {
          ...binding.workflow,
          content: {
            name: 'Vuln scan',
            jobs: {
              ports: { run: 'nmap', defaults: { topPorts: '1000' } },
              vulns: {
                run: 'nmap',
                category: ToolCategory.VULNERABILITIES,
                defaults: { scripts: 'vuln' },
              },
            },
          },
        },
      });

      await ctx.service.update(PROJECT_ID, WORKSPACE_ID, 'b-1', {
        tools: [
          { toolId: 't-1', category: ToolCategory.VULNERABILITIES },
          { toolId: 't-1', category: ToolCategory.PORTS_SCANNER },
        ],
      });

      const [, saved] = ctx.workflowsService.updateWorkflow.mock.calls[0] as [
        string,
        { content: { jobs: Record<string, { category: string; defaults: object }> } },
      ];
      expect(
        Object.values(saved.content.jobs).map((job) => [job.category, job.defaults]),
      ).toEqual([
        [ToolCategory.VULNERABILITIES, { scripts: 'vuln' }],
        [ToolCategory.PORTS_SCANNER, { topPorts: '1000' }],
      ]);
    });

    it('refuses a workflow the project does not own', async () => {
      const ctx = setup();
      ctx.bindingRepo.findOne.mockResolvedValue({
        ...binding,
        workflow: { ...binding.workflow, filePath: 'domain_discovery.yaml' },
      });
      await expect(
        ctx.service.update(PROJECT_ID, WORKSPACE_ID, 'b-1', { name: 'x' }),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(ctx.workflowsService.updateWorkflow).not.toHaveBeenCalled();
    });

    it('keeps the schedules and drops target triggers left in an old project workflow', async () => {
      const ctx = setup();
      ctx.bindingRepo.findOne.mockResolvedValue({
        ...binding,
        workflow: {
          ...binding.workflow,
          content: {
            ...binding.workflow.content,
            on: { schedule: '0 0 */3 * *', target: [] },
          },
        },
      });

      await ctx.service.update(PROJECT_ID, WORKSPACE_ID, 'b-1', {
        name: 'Renamed',
      });

      expect(ctx.workflowsService.updateWorkflow).toHaveBeenCalledWith(
        'w-1',
        {
          name: 'Renamed',
          content: {
            name: 'Renamed',
            jobs: { nuclei: { run: 'nuclei' } },
            on: { schedule: '0 0 */3 * *' },
          },
        },
        { id: WORKSPACE_ID },
      );
    });
  });

  describe('remove', () => {
    it('deletes an owned workflow and only unbinds a foreign one', async () => {
      const ctx = setup();
      ctx.bindingRepo.findOne.mockResolvedValueOnce(binding);
      await ctx.service.remove(PROJECT_ID, 'b-1');
      expect(ctx.workflowRepo.delete).toHaveBeenCalledWith('w-1');

      ctx.bindingRepo.findOne.mockResolvedValueOnce({
        ...binding,
        workflow: { ...binding.workflow, filePath: 'domain_discovery.yaml' },
      });
      await ctx.service.remove(PROJECT_ID, 'b-1');
      expect(ctx.bindingRepo.delete).toHaveBeenCalledWith('b-1');
      expect(ctx.workflowRepo.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('getLastRunForBindings', () => {
    it('skips a run with no job rows left', async () => {
      const ctx = setup();
      ctx.dataSource.query.mockResolvedValue([
        { projectWorkflowId: 'b-1', id: 'r-1', totalJobs: 0, status: 'pending' },
        { projectWorkflowId: 'b-2', id: 'r-2', totalJobs: 3, status: 'completed' },
      ]);
      const runs = await ctx.service.getLastRunForBindings(['b-1', 'b-2']);
      expect(runs.has('b-1')).toBe(false);
      expect(runs.get('b-2')).toEqual(
        expect.objectContaining({ id: 'r-2', status: 'completed' }),
      );
    });
  });
});
