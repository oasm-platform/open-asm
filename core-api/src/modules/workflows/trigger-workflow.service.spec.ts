import { JobRunType } from '@/common/enums/enum';
import { WorkflowRunnerService } from '@/modules/jobs-registry/workflow-runner.service';
import type { Target } from '@/modules/targets/entities/target.entity';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import type { Workflow } from './entities/workflow.entity';
import { TriggerWorkflowService } from './trigger-workflow.service';

describe('TriggerWorkflowService', () => {
  let service: TriggerWorkflowService;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  let capturedHandler: Function;

  const mockWorkflowRunner = {
    startRun: jest.fn(),
    findUnfinishedRun: jest.fn(),
  };

  const mockEventEmitter = {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
    onAny: jest.fn().mockImplementation((handler: Function) => {
      capturedHandler = handler;
    }),
  };

  const mockDataSource = {
    getRepository: jest.fn(),
  };

  const mockTarget = {
    id: 'target-uuid',
    value: 'example.com',
    workspaceId: 'workspace-uuid',
  } as Target;

  const mockWorkflow = {
    id: 'workflow-uuid',
    name: 'domain_discovery',
    content: {
      jobs: [
        { name: 'Scan Subdomain', run: 'subfinder' },
        { name: 'Port Scan', run: 'naabu', needs: ['Scan Subdomain'] },
      ],
    },
    workspace: { id: 'workspace-uuid' },
  } as unknown as Workflow;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TriggerWorkflowService,
        {
          provide: WorkflowRunnerService,
          useValue: mockWorkflowRunner,
        },
        {
          provide: EventEmitter2,
          useValue: mockEventEmitter,
        },
        {
          provide: DataSource,
          useValue: mockDataSource,
        },
      ],
    }).compile();

    service = module.get<TriggerWorkflowService>(TriggerWorkflowService);

    // Setup getWorkflowByEvent mock: mock the DataSource repo chain
    const mockQueryBuilder = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };
    mockDataSource.getRepository.mockReturnValue({
      createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
    });
    mockQueryBuilder.getOne.mockResolvedValue(mockWorkflow);

    mockWorkflowRunner.startRun.mockResolvedValue({
      jobHistory: { id: 'history-1' },
      dispatched: 1,
    });
    mockWorkflowRunner.findUnfinishedRun.mockResolvedValue(null);
  });

  /** Helper: invoke handler and flush microtasks so the void promise chain completes */
  async function invokeHandler(
    event: string,
    payload: Target,
    ...rest: unknown[]
  ) {
    capturedHandler(event, payload, ...rest);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  describe('onModuleInit', () => {
    it('should register an onAny event listener', () => {
      service.onModuleInit();
      expect(mockEventEmitter.onAny).toHaveBeenCalledWith(
        expect.any(Function),
      );
      expect(capturedHandler).toBeDefined();
    });

    it('starts a run scoped to the event target', async () => {
      service.onModuleInit();
      await invokeHandler('target.domain.create', mockTarget);

      expect(mockWorkflowRunner.startRun).toHaveBeenCalledWith({
        workflow: mockWorkflow,
        workspaceId: 'workspace-uuid',
        jobName: 'domain_discovery - example.com',
        jobRunType: JobRunType.MANUAL,
        targetIds: ['target-uuid'],
      });
    });

    it('narrows the run to the accepted assets of a known-host import', async () => {
      service.onModuleInit();
      await invokeHandler('target.domain.known-assets-import', mockTarget, {
        assetIds: ['asset-1', 'asset-2', ''],
      });

      expect(mockWorkflowRunner.startRun).toHaveBeenCalledWith({
        workflow: mockWorkflow,
        workspaceId: 'workspace-uuid',
        jobName: 'domain_discovery - example.com',
        jobRunType: JobRunType.MANUAL,
        targetIds: ['target-uuid'],
        assetIds: ['asset-1', 'asset-2'],
      });
    });

    it('starts nothing, quietly, when the workspace is banned', async () => {
      const mockQb = (mockDataSource.getRepository() as {
        createQueryBuilder: () => { getOne: jest.Mock };
      }).createQueryBuilder();
      mockQb.getOne.mockResolvedValue({
        ...mockWorkflow,
        workspace: { id: 'workspace-uuid', banned: true, banReason: 'abuse', banExpires: null },
      });
      service.onModuleInit();

      const result = await service.trigger('target.domain.create', mockTarget);

      expect(result).toEqual({ workflowId: 'workflow-uuid', success: true });
      expect(mockWorkflowRunner.startRun).not.toHaveBeenCalled();
      expect(mockWorkflowRunner.findUnfinishedRun).not.toHaveBeenCalled();
    });

    it('records a run as scheduled when the event says the schedule started it', async () => {
      service.onModuleInit();
      await invokeHandler('target.domain.re-scan', mockTarget, {
        jobRunType: JobRunType.SCHEDULED,
      });

      expect(mockWorkflowRunner.startRun).toHaveBeenCalledWith(
        expect.objectContaining({ jobRunType: JobRunType.SCHEDULED }),
      );
    });

    it('treats any other third event argument as a manual run', async () => {
      service.onModuleInit();
      await invokeHandler('target.domain.re-scan', mockTarget, {
        jobRunType: 'nightly',
      });

      expect(mockWorkflowRunner.startRun).toHaveBeenCalledWith(
        expect.objectContaining({ jobRunType: JobRunType.MANUAL }),
      );
    });

    it('does not start a run when no workflow matches the event', async () => {
      (
        mockDataSource.getRepository('').createQueryBuilder as jest.Mock
      )().getOne.mockResolvedValue(null);

      service.onModuleInit();
      await invokeHandler('target.domain.create', mockTarget);

      expect(mockWorkflowRunner.startRun).not.toHaveBeenCalled();
    });

    it('looks the workflow up in the workspace the target event carries', async () => {
      service.onModuleInit();
      await invokeHandler('target.domain.create', mockTarget);

      const builder = (
        mockDataSource.getRepository('').createQueryBuilder as jest.Mock
      )() as { andWhere: jest.Mock };
      expect(builder.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('workspaceId'),
        expect.objectContaining({ workspaceId: 'workspace-uuid' }),
      );
    });

    it('ignores an event whose payload is not a target', async () => {
      service.onModuleInit();
      await invokeHandler('project.deleting', { projectId: 'p-1' });

      expect(mockDataSource.getRepository).not.toHaveBeenCalled();
      expect(mockWorkflowRunner.startRun).not.toHaveBeenCalled();
    });

    it('succeeds without a run when every step is filtered out', async () => {
      mockWorkflowRunner.startRun.mockResolvedValue({
        jobHistory: null,
        dispatched: 0,
      });

      const result = await service.trigger('target.domain.create', mockTarget);

      expect(result).toEqual({ workflowId: 'workflow-uuid', success: true });
    });
  });

  describe('trigger', () => {
    it('RED: success → returns { success: true, workflowId }', async () => {
      const result = await service.trigger('target.domain.create', mockTarget);

      expect(result).toEqual({ workflowId: 'workflow-uuid', success: true });
    });

    it('reports a workflow without jobs as a failure', async () => {
      const emptyWorkflow = {
        ...mockWorkflow,
        content: { jobs: [] },
      };
      (
        mockDataSource.getRepository('').createQueryBuilder as jest.Mock
      )().getOne.mockResolvedValue(emptyWorkflow);

      const result = await service.trigger('target.domain.create', mockTarget);

      expect(result.success).toBe(false);
      expect(result.error).toContain('does not have any jobs');
      expect(mockWorkflowRunner.startRun).not.toHaveBeenCalled();
    });

    it('RED: orphan configProfileId → returns { success: false, error } with profileId, warn-logs it', async () => {
      const orphanWorkflow = {
        ...mockWorkflow,
        content: {
          jobs: [
            {
              name: 'Nuclei',
              run: 'nuclei',
              configProfileId: 'orphan-profile-id',
            },
          ],
        },
      };
      (
        mockDataSource.getRepository('').createQueryBuilder as jest.Mock
      )().getOne.mockResolvedValue(orphanWorkflow);
      mockWorkflowRunner.startRun.mockRejectedValue(
        new Error('ToolConfigProfile orphan-profile-id not found'),
      );

      const result = await service.trigger('target.domain.create', mockTarget);

      expect(result.success).toBe(false);
      expect(result.workflowId).toBe('workflow-uuid');
      expect(result.error).toContain('orphan-profile-id');
    });
  });

  describe('scheduled overlap', () => {
    it('skips a scheduled run while the same target still has an unfinished run', async () => {
      mockWorkflowRunner.findUnfinishedRun.mockResolvedValue('history-0');

      const result = await service.trigger(
        'target.domain.re-scan',
        mockTarget,
        JobRunType.SCHEDULED,
      );

      expect(mockWorkflowRunner.findUnfinishedRun).toHaveBeenCalledWith({
        workflowId: 'workflow-uuid',
        targetId: 'target-uuid',
      });
      expect(mockWorkflowRunner.startRun).not.toHaveBeenCalled();
      expect(result).toEqual({ workflowId: 'workflow-uuid', success: true });
    });

    it('starts a scheduled run once the previous one has finished', async () => {
      const result = await service.trigger(
        'target.domain.re-scan',
        mockTarget,
        JobRunType.SCHEDULED,
      );

      expect(mockWorkflowRunner.startRun).toHaveBeenCalledWith(
        expect.objectContaining({ jobRunType: JobRunType.SCHEDULED }),
      );
      expect(result).toEqual({ workflowId: 'workflow-uuid', success: true });
    });

    it('never holds back a manual run', async () => {
      mockWorkflowRunner.findUnfinishedRun.mockResolvedValue('history-0');

      await service.trigger('target.domain.re-scan', mockTarget);

      expect(mockWorkflowRunner.findUnfinishedRun).not.toHaveBeenCalled();
      expect(mockWorkflowRunner.startRun).toHaveBeenCalled();
    });
  });
});
