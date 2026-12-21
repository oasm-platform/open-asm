import { WORKER_TIMEOUT } from '@/common/constants/app.constants';
import { Logger } from '@nestjs/common';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import { ToolCategory, WorkerType } from '@/common/enums/enum';

import { randomUUID } from 'crypto';
import type { Repository } from 'typeorm';
import { And, ILike, In, Not, QueryFailedError } from 'typeorm';
import type { Tool } from './entities/tools.entity';
import { ToolConfigProfile } from './entities/tool-config-profiles.entity';
import type { WorkspaceTool } from './entities/workspace-tools.entity';
import { ToolsService } from './tools.service';
import { InvalidInputError } from '@/common/errors/domain.errors';

// ── Mock factories ──────────────────────────────────────────────────
const mockRepo = () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  save: jest.fn(),
  remove: jest.fn().mockResolvedValue(undefined),
  delete: jest.fn().mockResolvedValue(undefined),
  create: jest.fn(),
  createQueryBuilder: jest.fn(),
  findAndCount: jest.fn().mockResolvedValue([[], 0]),
  manager: { query: jest.fn().mockResolvedValue(undefined) },
});

const mockWorkersService = () => ({
  repo: {
    createQueryBuilder: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(0),
      getRawMany: jest.fn().mockResolvedValue([]),
    }),
    manager: { query: jest.fn().mockResolvedValue(undefined) },
  },
});

const makeTool = (overrides: Partial<Tool> & { name: string }): Tool => ({
  id: randomUUID(),
  description: '',
  version: '',
  logoUrl: '',
  isBuiltIn: false,
  isOfficialSupport: false,
  type: WorkerType.CONNECTOR,
  priority: 'medium' as any,
  categories: [{ name: 'vulnerabilities', targetTypes: ['DOMAIN', 'IP', 'CIDR'] }] as any,
  ...overrides,
});

// ── Tests ───────────────────────────────────────────────────────────
describe('ToolsService — readiness flags', () => {
  let service: ToolsService;
  let toolsRepo: ReturnType<typeof mockRepo>;
  let workspaceToolRepo: ReturnType<typeof mockRepo>;
  let profilesRepo: ReturnType<typeof mockRepo>;
  let workersService: ReturnType<typeof mockWorkersService>;
  let connectorRegistry: Record<string, jest.Mock>;

  beforeEach(() => {
    toolsRepo = mockRepo();
    workspaceToolRepo = mockRepo();
    profilesRepo = mockRepo();
    workersService = mockWorkersService();
    connectorRegistry = {
      getConnector: jest.fn(),
      getConnectorSchema: jest.fn(),
      getEffectiveSchema: jest.fn(),
      getAllConnectors: jest.fn().mockReturnValue([]),
      getFormerSlugs: jest.fn().mockReturnValue([]),
      isFormerSlug: jest.fn().mockReturnValue(false),
    };

    service = new ToolsService(
      toolsRepo as unknown as Repository<Tool>,
      workspaceToolRepo as unknown as Repository<WorkspaceTool>,
      workersService.repo as any,
      profilesRepo,
      connectorRegistry as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('hasProfile helper', () => {
    it('should return true when profile exists for workspace+tool', async () => {
      profilesRepo.findOne.mockResolvedValue({ id: 'prof-1' });

      const result = await service.hasProfile('ws-001', 'tool-001');

      expect(result).toBe(true);
      expect(profilesRepo.findOne).toHaveBeenCalledWith({
        where: {
          workspace: { id: 'ws-001' },
          tool: { id: 'tool-001' },
        },
      });
    });

    it('should return false when no profile exists', async () => {
      profilesRepo.findOne.mockResolvedValue(null);

      const result = await service.hasProfile('ws-001', 'tool-001');

      expect(result).toBe(false);
    });
  });

  describe('getManyTools — hasConfigProfile and isReady', () => {

    it('should include isReady=true for built-in tool (always ready)', async () => {
      const builtInTool = makeTool({
        id: 'tool-3', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      toolsRepo.findAndCount.mockResolvedValue([[builtInTool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      workersService.repo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(2),
        getRawMany: jest.fn().mockResolvedValue([]),
      });

      const result = await service.getManyTools({
        page: 1, limit: 10,
      } as any, 'ws-001');

      const tool = result.data[0] as any;
      expect(tool.hasConfigProfile).toBeUndefined();
      expect(tool.isReady).toBe(true);
    });
  });

  describe('getManyTools — availableWorkersCount', () => {
    it('counts only workers seen within the worker timeout, so retained offline ones are not available', async () => {
      const now = new Date('2026-11-27T10:00:00.000Z').getTime();
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const builtIn = makeTool({
        id: 'tool-builtin', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      const connector = makeTool({ id: 'tool-connector', name: 'nuclei' });
      toolsRepo.findAndCount.mockResolvedValue([[builtIn, connector], 2]);
      workspaceToolRepo.find.mockResolvedValue([]);
      const builtInCount = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(1),
      };
      const perToolCount = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      workersService.repo.createQueryBuilder
        .mockReturnValueOnce(builtInCount)
        .mockReturnValueOnce(perToolCount);

      await service.getManyTools({ page: 1, limit: 10 } as any, 'ws-001');

      const liveSince = { liveSince: new Date(now - WORKER_TIMEOUT) };
      expect(builtInCount.andWhere).toHaveBeenCalledWith(
        'w."lastSeenAt" >= :liveSince',
        liveSince,
      );
      expect(perToolCount.andWhere).toHaveBeenCalledWith(
        'w."lastSeenAt" >= :liveSince',
        liveSince,
      );
    });
  });

  describe('getManyTools — preinstalled connector worker count', () => {
    // "Built-in" for a preinstalled connector is a console label (the
    // `preinstalled` flag), not a type: the filter matches the type only.
    it('returns only BUILT_IN rows under the built-in type filter', async () => {
      connectorRegistry.getAllConnectors.mockReturnValue([
        { slug: 'subfinder', preinstalled: true },
        { slug: 'nuclei' },
      ]);
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools(
        { page: 1, limit: 10, type: WorkerType.BUILT_IN } as any,
        'ws-001',
      );

      expect(toolsRepo.findAndCount.mock.calls[0][0].where).toEqual({
        type: WorkerType.BUILT_IN,
      });
    });

    it('takes installed from the workspace_tools row and stays ready without a profile', async () => {
      const subfinder = makeTool({ id: 'tool-subfinder', name: 'subfinder' });
      const naabu = makeTool({ id: 'tool-naabu', name: 'naabu' });
      connectorRegistry.getConnector.mockImplementation((name: string) =>
        ['subfinder', 'naabu'].includes(name) ? { slug: name, preinstalled: true } : null,
      );
      connectorRegistry.getConnectorSchema.mockReturnValue({ type: 'object' });
      toolsRepo.findAndCount.mockResolvedValue([[subfinder, naabu], 2]);
      workspaceToolRepo.find.mockResolvedValue([{ tool: subfinder, isEnabled: true }]);
      profilesRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({ page: 1, limit: 10 } as any, 'ws-001');

      const byName = new Map(result.data.map((t: any) => [t.name, t]));
      expect(byName.get('subfinder')).toEqual(
        expect.objectContaining({ isInstalled: true, isReady: true, preinstalled: true }),
      );
      expect(byName.get('naabu')).toEqual(
        expect.objectContaining({ isInstalled: false, preinstalled: true }),
      );
    });

    it('keeps the connector type filter free of the built-in branch', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools(
        { page: 1, limit: 10, type: WorkerType.CONNECTOR } as any,
        'ws-001',
      );

      expect(toolsRepo.findAndCount.mock.calls[0][0].where).toEqual({
        type: WorkerType.CONNECTOR,
      });
    });

    it('counts only node-mode workers, the ones that can claim a connector', async () => {
      const builtIn = makeTool({
        id: 'tool-builtin', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      const preinstalled = makeTool({ id: 'tool-subfinder', name: 'subfinder' });
      connectorRegistry.getConnector.mockImplementation((name: string) =>
        name === 'subfinder' ? { slug: 'subfinder', preinstalled: true } : null,
      );
      toolsRepo.findAndCount.mockResolvedValue([[builtIn, preinstalled], 2]);
      workspaceToolRepo.find.mockResolvedValue([]);
      const counter = (count: number) => ({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(count),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      });
      const allBuiltIn = counter(5);
      const nodeOnly = counter(2);
      workersService.repo.createQueryBuilder
        .mockReturnValueOnce(allBuiltIn)
        .mockReturnValueOnce(nodeOnly)
        .mockReturnValue(counter(0));

      const result = await service.getManyTools({ page: 1, limit: 10 } as any, 'ws-001');

      const byName = new Map(result.data.map((t: any) => [t.name, t]));
      expect((byName.get('host-probe')).availableWorkersCount).toBe(5);
      expect((byName.get('subfinder')).availableWorkersCount).toBe(2);
      expect(allBuiltIn.andWhere).not.toHaveBeenCalledWith(
        'w."runMode" = :nodeMode',
        expect.anything(),
      );
      expect(nodeOnly.andWhere).toHaveBeenCalledWith('w."runMode" = :nodeMode', {
        nodeMode: 'node',
      });
    });

    // Dispatch gives subdomains/http_probe connector jobs only to workers
    // that advertise structured connector data, so older node workers cannot
    // run httpx even though they can run naabu.
    it('counts only structured-data capable workers for a structured-only preinstalled connector', async () => {
      const httpx = makeTool({
        id: 'tool-httpx',
        name: 'httpx',
        categories: [{ name: 'http_probe', targetTypes: ['DOMAIN'] }] as any,
      });
      const naabu = makeTool({
        id: 'tool-naabu',
        name: 'naabu',
        categories: [{ name: 'ports_scanner', targetTypes: ['DOMAIN'] }] as any,
      });
      connectorRegistry.getConnector.mockImplementation((name: string) =>
        ['httpx', 'naabu'].includes(name) ? { slug: name, preinstalled: true } : null,
      );
      toolsRepo.findAndCount.mockResolvedValue([[httpx, naabu], 2]);
      workspaceToolRepo.find.mockResolvedValue([]);
      const counter = (count: number) => ({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(count),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      });
      workersService.repo.createQueryBuilder.mockImplementation(() => {
        const q = counter(0);
        q.getCount.mockImplementation(() =>
          Promise.resolve(
            q.andWhere.mock.calls.some(([sql]) => sql === 'w."structuredConnectorData" = true')
              ? 1
              : 3,
          ),
        );
        return q;
      });

      const result = await service.getManyTools({ page: 1, limit: 10 } as any, 'ws-001');

      const byName = new Map(result.data.map((t: any) => [t.name, t]));
      expect((byName.get('httpx')).availableWorkersCount).toBe(1);
      expect((byName.get('naabu')).availableWorkersCount).toBe(3);
    });

    // Dispatch gives screenshot connector jobs only to workers that take the
    // image from finding data.
    it('counts only workers that read finding data for the screenshot connector', async () => {
      const screenshot = makeTool({
        id: 'tool-screenshot',
        name: 'screenshot',
        categories: [{ name: 'screenshot', targetTypes: ['DOMAIN'] }] as any,
      });
      const naabu = makeTool({
        id: 'tool-naabu',
        name: 'naabu',
        categories: [{ name: 'ports_scanner', targetTypes: ['DOMAIN'] }] as any,
      });
      connectorRegistry.getConnector.mockImplementation((name: string) =>
        ['screenshot', 'naabu'].includes(name) ? { slug: name, preinstalled: true } : null,
      );
      toolsRepo.findAndCount.mockResolvedValue([[screenshot, naabu], 2]);
      workspaceToolRepo.find.mockResolvedValue([]);
      workersService.repo.createQueryBuilder.mockImplementation(() => {
        const q = {
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getCount: jest.fn(),
          select: jest.fn().mockReturnThis(),
          addSelect: jest.fn().mockReturnThis(),
          groupBy: jest.fn().mockReturnThis(),
          getRawMany: jest.fn().mockResolvedValue([]),
        };
        q.getCount.mockImplementation(() =>
          Promise.resolve(
            q.andWhere.mock.calls.some(([sql]) => sql === 'w."singleDataFromFindings" = true')
              ? 1
              : 3,
          ),
        );
        return q;
      });

      const result = await service.getManyTools({ page: 1, limit: 10 } as any, 'ws-001');

      const byName = new Map(result.data.map((t: any) => [t.name, t]));
      expect((byName.get('screenshot')).availableWorkersCount).toBe(1);
      expect((byName.get('naabu')).availableWorkersCount).toBe(3);
    });
  });

  describe('hasConnectorWorker', () => {
    const counter = (count: number) => ({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(count),
    });

    it.each([
      [1, true],
      [0, false],
    ])('with %i node-mode worker(s) answers %s', async (count, expected) => {
      workersService.repo.createQueryBuilder.mockReturnValue(counter(count));

      await expect(service.hasConnectorWorker('ws-001')).resolves.toBe(expected);
    });

    // Failing a job is final: an offline worker keeps its row, and while it
    // reboots its queue waits for it as before.
    it('counts every registered node-mode worker of the workspace or cloud, online or not', async () => {
      const query = counter(1);
      workersService.repo.createQueryBuilder.mockReturnValue(query);

      await service.hasConnectorWorker('ws-001');

      expect(query.where).toHaveBeenCalledWith(
        '(w."workspaceId" = :workspaceId OR w."scope" = :cloudScope)',
        expect.objectContaining({ workspaceId: 'ws-001' }),
      );
      expect(query.andWhere).toHaveBeenCalledWith('w.type = :type', { type: WorkerType.BUILT_IN });
      expect(query.andWhere).toHaveBeenCalledWith('w."runMode" = :nodeMode', { nodeMode: 'node' });
      expect(query.andWhere).not.toHaveBeenCalledWith(
        'w."lastSeenAt" >= :liveSince',
        expect.anything(),
      );
      expect(query.andWhere).not.toHaveBeenCalledWith(
        'w."structuredConnectorData" = true',
      );
    });

    // Dispatch keeps subdomains/http_probe jobs from workers without the
    // capability, so only capable workers can run them.
    it('counts only structured-data capable workers when asked', async () => {
      const query = counter(1);
      workersService.repo.createQueryBuilder.mockReturnValue(query);

      await service.hasConnectorWorker('ws-001', { structuredData: true });

      expect(query.andWhere).toHaveBeenCalledWith('w."structuredConnectorData" = true');
    });

    it('counts only workers that read finding data when asked', async () => {
      const query = counter(1);
      workersService.repo.createQueryBuilder.mockReturnValue(query);

      await service.hasConnectorWorker('ws-001', { singleDataFromFindings: true });

      expect(query.andWhere).toHaveBeenCalledWith('w."singleDataFromFindings" = true');
      expect(query.andWhere).not.toHaveBeenCalledWith('w."structuredConnectorData" = true');
    });
  });

  // ── Search tests ────────────────────────────────────────────────────
  const mockWorkerCount = () => {
    workersService.repo.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(0),
      getRawMany: jest.fn().mockResolvedValue([]),
    });
  };

  describe('getManyTools — search filter', () => {
    it('should return all tools when search is empty string', async () => {
      const tool = makeTool({ id: 't1', name: 'nuclei', description: 'vuln scanner' });
      toolsRepo.findAndCount.mockResolvedValue([[tool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1, limit: 10, search: '',
      } as any, 'ws-001');

      expect(result.data).toHaveLength(1);
      // No ILike in where — plain findAndCount called
      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.where).toBeUndefined();
    });

    it('should filter tools by name match (case-insensitive)', async () => {
      const nuclei = makeTool({ id: 't1', name: 'nuclei', description: 'scan vulns' });
      toolsRepo.findAndCount.mockResolvedValue([[nuclei], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1, limit: 10, search: 'nucle',
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      // The where should contain ILike conditions
      expect(callArg.where).toBeDefined();
      // findAndCount returns the filtered subset
      expect(result.data).toHaveLength(1);
      expect(result.data[0].name).toBe('nuclei');
    });

    it('should filter tools by description match', async () => {
      const tool = makeTool({
        id: 't1', name: 'subfinder',
        description: 'Find subdomains of websites',
      });
      toolsRepo.findAndCount.mockResolvedValue([[tool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1, limit: 10, search: 'subdomain',
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.where).toBeDefined();
      expect(result.data).toHaveLength(1);
    });

    it('should combine search with category filter', async () => {
      const tool = makeTool({ id: 't1', name: 'nuclei' });
      toolsRepo.findAndCount.mockResolvedValue([[tool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1, limit: 10, search: 'nuclei', category: ToolCategory.VULNERABILITIES,
      } as any, 'ws-001');

      expect(result.data).toHaveLength(1);
      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.where).toBeDefined();
    });

    it('filters by category with a jsonb containment on categories', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools({
        page: 1, limit: 10, category: ToolCategory.URL_DISCOVERY,
      } as any, 'ws-001');

      const where = toolsRepo.findAndCount.mock.calls[0][0].where;
      const branch = (Array.isArray(where) ? where[0] : where) as Record<string, any>;
      expect(branch).not.toHaveProperty('category');
      expect(branch.categories.getSql('"categories"')).toBe('"categories" @> :categoryFilter::jsonb');
      expect(branch.categories.objectLiteralParameters).toEqual({
        categoryFilter: JSON.stringify([{ name: 'url_discovery' }]),
      });
    });

    it('should combine search with type filter', async () => {
      const tool = makeTool({ id: 't1', name: 'nuclei', type: WorkerType.CONNECTOR });
      toolsRepo.findAndCount.mockResolvedValue([[tool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1, limit: 10, search: 'nuclei', type: WorkerType.CONNECTOR,
      } as any, 'ws-001');

      expect(result.data).toHaveLength(1);
    });

    it('should return empty when search matches nothing', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1, limit: 10, search: 'nonexistent',
      } as any, 'ws-001');

      expect(result.data).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it('should trim whitespace from search input', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools({
        page: 1, limit: 10, search: '   nuclei   ',
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.where).toBeDefined();
    });

    it('should treat whitespace-only search as empty', async () => {
      const tool = makeTool({ id: 't1', name: 'nuclei' });
      toolsRepo.findAndCount.mockResolvedValue([[tool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools({
        page: 1, limit: 10, search: '   ',
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      // whitespace-only → no search where clause
      expect(callArg.where).toBeUndefined();
    });

    it('should apply search in non-workspace path (no workspaceId)', async () => {
      const tool = makeTool({ id: 't1', name: 'nuclei' });
      toolsRepo.findAndCount.mockResolvedValue([[tool], 1]);

      const result = await service.getManyTools({
        page: 1, limit: 10, search: 'nuclei',
      } as any);

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.where).toBeDefined();
      expect(result.data).toHaveLength(1);
    });
  });

  describe('getManyTools — sortBy / sortOrder', () => {
    it('should keep legacy default sort (name ASC) when sortBy is not overridden', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools({
        page: 1, limit: 10,
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.order).toEqual({ name: 'ASC' });
    });

    it('should respect custom sortBy and sortOrder', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools({
        page: 1, limit: 10, sortBy: 'updatedAt', sortOrder: 'DESC',
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.order).toEqual({ updatedAt: 'DESC' });
    });

    it('should fall back to legacy default for non-whitelisted sortBy', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      await service.getManyTools({
        page: 1, limit: 10, sortBy: 'passwordHash; DROP TABLE tools', sortOrder: 'DESC',
      } as any, 'ws-001');

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.order).toEqual({ name: 'ASC' });
    });

    it('should use default sort in non-workspace path', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);

      await service.getManyTools({
        page: 1, limit: 10,
      } as any);

      const callArg = toolsRepo.findAndCount.mock.calls[0][0];
      expect(callArg.order).toEqual({ name: 'ASC' });
    });
  });

  describe('getManyTools — agentTool filter', () => {
    beforeEach(() => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      connectorRegistry.getAllConnectors.mockReturnValue([
        { slug: 'acunetix', agentTool: true },
        { slug: 'wpscan' },
      ]);
    });

    const whereFor = async (query: Record<string, unknown>) => {
      await service.getManyTools({ page: 1, limit: 10, ...query } as any);
      const [options] = toolsRepo.findAndCount.mock.calls[0] as [
        { where: unknown },
      ];
      return options.where;
    };

    it('agentTool=true matches built-ins OR manifest-flagged connectors', async () => {
      expect(await whereFor({ agentTool: true })).toEqual([
        { type: WorkerType.BUILT_IN },
        { name: In(['acunetix']) },
      ]);
    });

    it('agentTool=false excludes built-ins and manifest-flagged connectors', async () => {
      expect(await whereFor({ agentTool: false })).toEqual({
        type: Not(WorkerType.BUILT_IN),
        name: Not(In(['acunetix'])),
      });
    });

    it('agentTool=true keeps a non-built-in type filter intact', async () => {
      expect(
        await whereFor({ agentTool: true, type: WorkerType.CONNECTOR }),
      ).toEqual({ type: WorkerType.CONNECTOR, name: In(['acunetix']) });
    });

    it('agentTool=false with type=built_in matches nothing', async () => {
      expect(
        await whereFor({ agentTool: false, type: WorkerType.BUILT_IN }),
      ).toEqual({ type: WorkerType.BUILT_IN, id: In([]) });
    });

    it('combines with search, requiring both name constraints', async () => {
      expect(await whereFor({ agentTool: false, search: 'scan' })).toEqual([
        {
          type: Not(WorkerType.BUILT_IN),
          name: And(Not(In(['acunetix'])), ILike('%scan%')),
        },
        {
          type: Not(WorkerType.BUILT_IN),
          name: Not(In(['acunetix'])),
          description: ILike('%scan%'),
        },
      ]);
    });

    it('flags built-in tools as agentTool=true in the response', async () => {
      toolsRepo.findAndCount.mockResolvedValue([
        [
          makeTool({ id: 't1', name: 'host-probe', type: WorkerType.BUILT_IN }),
          makeTool({ id: 't2', name: 'wpscan' }),
        ],
        2,
      ]);
      connectorRegistry.getConnector.mockReturnValue(null);

      const result = await service.getManyTools({ page: 1, limit: 10 } as any);

      expect(result.data.map((t) => t.agentTool)).toEqual([true, false]);
    });

    it('returns the manifest name as displayName for connectors only', async () => {
      toolsRepo.findAndCount.mockResolvedValue([
        [
          makeTool({ id: 't1', name: 'screenshot' }),
          makeTool({ id: 't2', name: 'host-probe', type: WorkerType.BUILT_IN }),
          makeTool({ id: 't3', name: 'gone' }),
        ],
        3,
      ]);
      connectorRegistry.getConnector.mockImplementation((name: string) =>
        name === 'screenshot' ? { name: 'Obscura browser' } : null,
      );

      const result = await service.getManyTools({ page: 1, limit: 10 } as any);

      expect(result.data.map((t) => t.displayName)).toEqual([
        'Obscura browser',
        undefined,
        undefined,
      ]);
    });
  });

  // ── End search tests ────────────────────────────────────────────────

  describe('getAgentTools — installed agent tools only', () => {
    beforeEach(() => {
      connectorRegistry.getConnector.mockImplementation((name: string) =>
        name === 'acunetix' || name === 'zap' ? { agentTool: true } : null,
      );
      connectorRegistry.getConnectorSchema.mockReturnValue(null);
    });

    const optionsFor = async (search?: string) => {
      await service.getAgentTools('ws-001', search);
      const [options] = toolsRepo.find.mock.calls[0] as [
        { where: unknown; order: unknown; take?: number },
      ];
      return options;
    };
    const whereFor = async (search?: string) =>
      (await optionsFor(search)).where;

    it('matches built-ins OR the agent connectors enabled in the workspace', async () => {
      workspaceToolRepo.find.mockResolvedValue([
        { tool: makeTool({ id: 'c1', name: 'acunetix' }) },
        { tool: makeTool({ id: 'c2', name: 'wpscan' }) }, // not an agent tool
        { tool: makeTool({ id: 'b1', name: 'host-probe', type: WorkerType.BUILT_IN }) },
      ]);

      expect(await whereFor()).toEqual([
        { type: WorkerType.BUILT_IN },
        { id: In(['c1']) },
      ]);
      expect(workspaceToolRepo.find).toHaveBeenCalledWith({
        where: { workspace: { id: 'ws-001' }, isEnabled: true },
        relations: ['tool'],
      });
    });

    it('leaves only built-ins when no agent connector is installed', async () => {
      workspaceToolRepo.find.mockResolvedValue([]);

      expect(await whereFor()).toEqual([
        { type: WorkerType.BUILT_IN },
        { id: In([]) },
      ]);
    });

    it('combines with search on name or description', async () => {
      workspaceToolRepo.find.mockResolvedValue([
        { tool: makeTool({ id: 'c1', name: 'acunetix' }) },
      ]);

      expect(await whereFor('scan')).toEqual([
        { type: WorkerType.BUILT_IN, name: ILike('%scan%') },
        { type: WorkerType.BUILT_IN, description: ILike('%scan%') },
        { id: In(['c1']), name: ILike('%scan%') },
        { id: In(['c1']), description: ILike('%scan%') },
      ]);
    });

    it('returns every match sorted by name, without paging', async () => {
      const options = await optionsFor();

      expect(options.order).toEqual({ name: 'ASC' });
      expect(options.take).toBeUndefined();
      expect(toolsRepo.findAndCount).not.toHaveBeenCalled();
    });

    it('returns a plain array flagged installed and agentTool, with config readiness', async () => {
      toolsRepo.find.mockResolvedValue([
        makeTool({ id: 'b1', name: 'host-probe', type: WorkerType.BUILT_IN }),
        makeTool({ id: 'c1', name: 'acunetix' }),
        makeTool({ id: 'c2', name: 'zap' }),
      ]);
      // acunetix needs config but has no profile; zap needs none.
      connectorRegistry.getConnectorSchema.mockImplementation((name: string) =>
        name === 'acunetix' ? { type: 'object' } : null,
      );
      profilesRepo.find.mockResolvedValue([]);

      const result = await service.getAgentTools('ws-001');

      expect(Array.isArray(result)).toBe(true);
      expect(
        result.map(({ name, isInstalled, agentTool, isReady }) => ({
          name,
          isInstalled,
          agentTool,
          isReady,
        })),
      ).toEqual([
        { name: 'host-probe', isInstalled: true, agentTool: true, isReady: true },
        { name: 'acunetix', isInstalled: true, agentTool: true, isReady: false },
        { name: 'zap', isInstalled: true, agentTool: true, isReady: true },
      ]);
    });
  });

  describe('former slugs — the legacy row is kept but not listed', () => {
    beforeEach(() => {
      connectorRegistry.getFormerSlugs = jest.fn().mockReturnValue(['screenshot']);
      connectorRegistry.isFormerSlug = jest
        .fn()
        .mockImplementation((slug: string) => slug === 'screenshot');
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
    });

    it('getManyTools excludes a former slug from the listing', async () => {
      await service.getManyTools({ page: 1, limit: 10 } as any);

      const [options] = toolsRepo.findAndCount.mock.calls[0] as [{ where: unknown }];
      expect(options.where).toEqual({ name: Not(In(['screenshot'])) });
    });

    it('getManyTools keeps a search on the name next to the exclusion', async () => {
      await service.getManyTools({ page: 1, limit: 10, search: 'obs' } as any);

      const [options] = toolsRepo.findAndCount.mock.calls[0] as [{ where: unknown[] }];
      expect(options.where).toEqual([
        { name: And(Not(In(['screenshot'])), ILike('%obs%')) },
        { name: Not(In(['screenshot'])), description: ILike('%obs%') },
      ]);
    });

    it('getInstalledTools leaves the legacy row out, the real one stays', async () => {
      toolsRepo.find.mockResolvedValueOnce([]);
      workspaceToolRepo.find.mockResolvedValueOnce([
        { tool: makeTool({ id: 'old', name: 'screenshot' }) },
        { tool: makeTool({ id: 'new', name: 'obscura' }) },
      ]);
      connectorRegistry.getConnectorSchema.mockReturnValue(null);

      const result = await service.getInstalledTools({}, 'ws-001');

      expect(result.data.map((tool) => tool.name)).toEqual(['obscura']);
    });

    it('getToolById still returns the legacy row', async () => {
      toolsRepo.findOne.mockResolvedValue(makeTool({ id: 'old', name: 'screenshot' }));
      connectorRegistry.getConnector.mockReturnValue({ name: 'Obscura browser' });

      const tool = await service.getToolById('old');

      expect(tool.name).toBe('screenshot');
      expect(tool.displayName).toBe('Obscura browser');
    });
  });

  describe('getInstalledTools — hasConfigProfile and isReady', () => {
    it('reads the install rows of the given workspace only', async () => {
      await service.getInstalledTools({}, 'ws-001');

      expect(workspaceToolRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { workspace: { id: 'ws-001' } } }),
      );
    });

    // TypeORM drops `{ id: undefined }`, which would read every workspace's
    // rows; an untyped caller without an id gets the built-ins only.
    it('lists only built-ins for a caller without a workspace id', async () => {
      const builtInTool = makeTool({ id: 'b1', name: 'host-probe', type: WorkerType.BUILT_IN });
      toolsRepo.find.mockResolvedValueOnce([builtInTool]);
      workspaceToolRepo.find.mockResolvedValueOnce([
        { tool: makeTool({ id: 'c1', name: 'nuclei' }) },
      ]);

      const { data } = await service.getInstalledTools(
        {},
        undefined as unknown as string,
      );

      expect(workspaceToolRepo.find).not.toHaveBeenCalled();
      expect(data.map((tool) => tool.id)).toEqual(['b1']);
    });

    it('marks every returned tool as installed for the console actions', async () => {
      const builtInTool = makeTool({
        id: 'tool-3', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      const connectorTool = makeTool({
        id: 'tool-1', name: 'nuclei', type: WorkerType.CONNECTOR,
      });
      toolsRepo.find.mockResolvedValueOnce([builtInTool]);
      workspaceToolRepo.find.mockResolvedValueOnce([{ tool: connectorTool }]);
      connectorRegistry.getConnectorSchema.mockReturnValue(null);

      const result = await service.getInstalledTools({}, 'ws-001');

      expect(result.data.map((tool) => tool.isInstalled)).toEqual([true, true]);
    });

    it('should always include isReady=true for built-in tools', async () => {
      const builtInTool = makeTool({
        id: 'tool-3', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      toolsRepo.find
        .mockResolvedValueOnce([builtInTool]);  // builtInTools
      workspaceToolRepo.find
        .mockResolvedValueOnce([]); // workspaceTools

      const result = await service.getInstalledTools(
        {}, 'ws-001',
      );

      const tool = result.data[0] as any;
      expect(tool.hasConfigProfile).toBeUndefined();
      expect(tool.isReady).toBe(true);
    });
  });

  describe('getToolById — hasConfigProfile and isReady', () => {
    it('should always include isReady=true for built-in tool', async () => {
      const builtInTool = makeTool({
        id: 'tool-3', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      toolsRepo.findOne.mockResolvedValue(builtInTool);

      const result = await service.getToolById('tool-3', 'ws-001');

      expect((result as any).hasConfigProfile).toBeUndefined();
      expect((result as any).isReady).toBe(true);
    });

    it('treats a disabled workspace tool as not installed and not ready', async () => {
      toolsRepo.findOne.mockResolvedValue(
        makeTool({ id: 't1', name: 'nuclei', type: WorkerType.CONNECTOR }),
      );
      workspaceToolRepo.findOne.mockResolvedValue({ id: 'wt1', isEnabled: false });
      profilesRepo.findOne.mockResolvedValue({ id: 'prof-1' });
      connectorRegistry.getConnectorSchema.mockReturnValue({ type: 'object' });

      const result = await service.getToolById('t1', 'ws-001');

      expect(result.isInstalled).toBe(false);
      expect(result.isReady).toBe(false);
    });

    it('treats an enabled workspace tool as installed', async () => {
      toolsRepo.findOne.mockResolvedValue(
        makeTool({ id: 't1', name: 'nuclei', type: WorkerType.CONNECTOR }),
      );
      workspaceToolRepo.findOne.mockResolvedValue({ id: 'wt1', isEnabled: true });
      connectorRegistry.getConnectorSchema.mockReturnValue(null);

      const result = await service.getToolById('t1', 'ws-001');

      expect(result.isInstalled).toBe(true);
      expect(result.isReady).toBe(true);
    });
  });

  describe('getToolSchema — schema endpoint semantics', () => {

    it('returns {schema:null, source:null} without throwing for built-in tool', async () => {
      const builtInTool = makeTool({
        id: 'tool-4', name: 'host-probe', type: WorkerType.BUILT_IN, isBuiltIn: true,
      });
      toolsRepo.findOne.mockResolvedValue(builtInTool);
      (connectorRegistry.getConnector).mockReturnValue(null);
      (connectorRegistry.getEffectiveSchema).mockReturnValue({
        schema: null,
        source: null,
      });

      const result = await service.getToolSchema('tool-4', 'ws-001');

      expect(result).toEqual({ schema: null, source: null });
    });
  });

  describe('ToolsService construction — required deps (#9)', () => {
    it('ToolsService constructs with required deps (no optional markers)', () => {
      const instance = new ToolsService(
        toolsRepo as unknown as Repository<Tool>,
        workspaceToolRepo as unknown as Repository<WorkspaceTool>,
        workersService.repo as any,
        profilesRepo,
        connectorRegistry as any,
      );
      expect(instance).toBeDefined();
    });
  });

  describe('ToolsService — batched profile lookup (#4)', () => {
    const mockWorkerCount = () => {
      workersService.repo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(2),
        getRawMany: jest.fn().mockResolvedValue([]),
      });
    };

    it('getManyTools batches profile lookup across tools', async () => {
      const tool1 = makeTool({ id: 'tool-1', name: 'nuclei' });
      const tool2 = makeTool({ id: 'tool-2', name: 'wpscan' });
      toolsRepo.findAndCount.mockResolvedValue([[tool1, tool2], 2]);
      workspaceToolRepo.find.mockResolvedValue([
        { tool: tool1, isEnabled: true },
        { tool: tool2, isEnabled: true },
      ]);
      // Only tool-1 has a profile row
      profilesRepo.find.mockResolvedValue([
        { id: 'prof-1', tool: { id: 'tool-1' } },
      ]);
      // nuclei has a schema; wpscan (known connector) has none
      (connectorRegistry.getConnectorSchema).mockImplementation(
        (name: string) => (name === 'nuclei' ? { type: 'object' } : null),
      );
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1,
        limit: 10,
      } as any, 'ws-001');

      // Exactly ONE profile query for both tools (In-operator)
      expect(profilesRepo.find).toHaveBeenCalledTimes(1);
      const findArg = (profilesRepo.find).mock.calls[0][0];
      const ids = [...(findArg.where.tool.id)._value].sort();
      expect(ids).toEqual(['tool-1', 'tool-2']);

      const byId = new Map(
        (result.data as Array<Record<string, unknown>>).map((t) => [t.id, t]),
      );
      expect(byId.get('tool-1')?.hasConfigProfile).toBe(true);
      expect(byId.get('tool-1')?.isReady).toBe(true); // has profile
      expect(byId.get('tool-2')?.hasConfigProfile).toBe(false);
      expect(byId.get('tool-2')?.isReady).toBe(true); // no schema → no config needed
    });

    it('getInstalledTools batches profile lookup across tools', async () => {
      const tool1 = makeTool({ id: 'tool-1', name: 'nuclei' });
      const tool2 = makeTool({ id: 'tool-2', name: 'wpscan' });
      toolsRepo.find.mockResolvedValueOnce([]); // builtInTools
      workspaceToolRepo.find.mockResolvedValueOnce([{ tool: tool1 }, { tool: tool2 }]);
      profilesRepo.find.mockResolvedValue([
        { id: 'prof-1', tool: { id: 'tool-1' } },
      ]);
      (connectorRegistry.getConnectorSchema).mockImplementation(
        (name: string) => (name === 'nuclei' ? { type: 'object' } : null),
      );

      const result = await service.getInstalledTools({}, 'ws-001');

      expect(profilesRepo.find).toHaveBeenCalledTimes(1);
      const findArg = (profilesRepo.find).mock.calls[0][0];
      const ids = [...(findArg.where.tool.id)._value].sort();
      expect(ids).toEqual(['tool-1', 'tool-2']);

      const byId = new Map(
        (result.data as Array<Record<string, unknown>>).map((t) => [t.id, t]),
      );
      expect(byId.get('tool-1')?.hasConfigProfile).toBe(true);
      expect(byId.get('tool-1')?.isReady).toBe(true);
      expect(byId.get('tool-2')?.hasConfigProfile).toBe(false);
      expect(byId.get('tool-2')?.isReady).toBe(true); // no schema → ready
    });

    it('getManyTools skips profile lookup for empty list', async () => {
      const builtInTool = makeTool({
        id: 'tool-3',
        name: 'subfinder',
        type: WorkerType.BUILT_IN,
        isBuiltIn: true,
      });
      toolsRepo.findAndCount.mockResolvedValue([[builtInTool], 1]);
      workspaceToolRepo.find.mockResolvedValue([]);
      mockWorkerCount();

      const result = await service.getManyTools({
        page: 1,
        limit: 10,
      } as any, 'ws-001');

      expect(profilesRepo.find).not.toHaveBeenCalled();
      expect((result.data[0] as any).isReady).toBe(true);
    });

    it('hasProfile single lookup unchanged', async () => {
      profilesRepo.findOne.mockResolvedValue({ id: 'prof-1' });
      const withProfile = await service.hasProfile('ws-001', 'tool-001');
      expect(withProfile).toBe(true);
      expect(profilesRepo.findOne).toHaveBeenCalledWith({
        where: {
          workspace: { id: 'ws-001' },
          tool: { id: 'tool-001' },
        },
      });

      profilesRepo.findOne.mockResolvedValue(null);
      const withoutProfile = await service.hasProfile('ws-001', 'tool-002');
      expect(withoutProfile).toBe(false);
    });
  });
});

describe('uninstallTool — cascades config profile deletion', () => {
  let service: ToolsService;
  let workspaceToolRepo: ReturnType<typeof mockRepo>;
  let profilesRepo: ReturnType<typeof mockRepo>;
  let txManager: { remove: jest.Mock; delete: jest.Mock };

  beforeEach(() => {
    workspaceToolRepo = mockRepo();
    profilesRepo = mockRepo();
    txManager = {
      remove: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    (workspaceToolRepo.manager as any).transaction = jest.fn(
      async (cb: (m: typeof txManager) => Promise<unknown>) => cb(txManager),
    );

    service = new ToolsService(
      mockRepo() as unknown as Repository<Tool>,
      workspaceToolRepo as unknown as Repository<WorkspaceTool>,
      mockWorkersService().repo as any,
      profilesRepo,
      {} as any, // connectorRegistry
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('removes the workspace_tools row AND deletes config profiles for the (workspace, tool) pair', async () => {
    workspaceToolRepo.findOne.mockResolvedValue({
      id: 'wt-1',
      tool: { id: 'tool-001', name: 'nuclei' },
    });

    const result = await service.uninstallTool(
      { toolId: 'tool-001' },
      'ws-001',
    );

    expect(result).toEqual({
      message: 'Tool uninstalled successfully.',
      toolId: 'tool-001',
      toolName: 'nuclei',
    });
    expect(workspaceToolRepo.findOne).toHaveBeenCalledWith({
      where: { tool: { id: 'tool-001' }, workspace: { id: 'ws-001' } },
      relations: { tool: true },
    });
    expect(workspaceToolRepo.manager.transaction).toHaveBeenCalledTimes(1);
    expect(txManager.remove).toHaveBeenCalledTimes(1);
    expect(txManager.delete).toHaveBeenCalledTimes(1);
    expect(txManager.delete).toHaveBeenCalledWith(ToolConfigProfile, {
      workspace: { id: 'ws-001' },
      tool: { id: 'tool-001' },
    });
    // atomicity: repo-level remove / profilesRepo.delete must not happen outside the transaction
    expect(workspaceToolRepo.remove).not.toHaveBeenCalled();
    expect(profilesRepo.delete).not.toHaveBeenCalled();
  });

  it('succeeds when the tool has NO config profiles (no-op profile delete, no throw)', async () => {
    workspaceToolRepo.findOne.mockResolvedValue({ id: 'wt-2' });

    const result = await service.uninstallTool(
      { toolId: 'tool-002' },
      'ws-002',
    );

    expect(result).toEqual({
      message: 'Tool uninstalled successfully.',
      toolId: 'tool-002',
      toolName: '',
    });
    expect(workspaceToolRepo.manager.transaction).toHaveBeenCalledTimes(1);
    expect(txManager.delete).toHaveBeenCalledTimes(1);
    expect(txManager.delete).toHaveBeenCalledWith(ToolConfigProfile, {
      workspace: { id: 'ws-002' },
      tool: { id: 'tool-002' },
    });
  });

  it('throws BadRequestException and deletes nothing when the tool is not installed', async () => {
    workspaceToolRepo.findOne.mockResolvedValue(null);

    await expect(
      service.uninstallTool({ toolId: 'tool-003' }, 'ws-003'),
    ).rejects.toThrow(new InvalidInputError('Tool is not installed in this workspace.'),
    );

    expect(workspaceToolRepo.manager.transaction).not.toHaveBeenCalled();
    expect(workspaceToolRepo.remove).not.toHaveBeenCalled();
    expect(txManager.delete).not.toHaveBeenCalled();
    expect(profilesRepo.delete).not.toHaveBeenCalled();
  });

  it('scopes the profile deletion to the uninstalled (workspace, tool) pair only', async () => {
    workspaceToolRepo.findOne.mockResolvedValue({ id: 'wt-4' });

    await service.uninstallTool({ toolId: 'tool-shared' }, 'ws-A');

    expect(txManager.delete).toHaveBeenCalledTimes(1);
    // criteria pins BOTH ids — profiles of the same tool in other workspaces are untouched
    expect(txManager.delete).toHaveBeenCalledWith(ToolConfigProfile, {
      workspace: { id: 'ws-A' },
      tool: { id: 'tool-shared' },
    });
  });
});

describe('ToolsService — preinstalled connectors', () => {
  let service: ToolsService;
  let toolsRepo: ReturnType<typeof mockRepo>;
  let workspaceToolRepo: ReturnType<typeof mockRepo>;
  const subfinder = makeTool({ id: 'pre-1', name: 'subfinder' });
  let preinstalled: { slug: string; preinstalled: boolean; agentTool: boolean };

  beforeEach(() => {
    preinstalled = { slug: 'subfinder', preinstalled: true, agentTool: true };
    toolsRepo = mockRepo();
    workspaceToolRepo = mockRepo();
    const connectorRegistry = {
      getConnector: jest.fn((name: string) =>
        name === 'subfinder' ? preinstalled : null,
      ),
      // subfinder declares a schema but no profile exists: still ready.
      getConnectorSchema: jest.fn((name: string) =>
        name === 'subfinder' ? { type: 'object' } : null,
      ),
      getAllConnectors: jest.fn().mockReturnValue([preinstalled]),
      getFormerSlugs: jest.fn().mockReturnValue([]),
      isFormerSlug: jest.fn().mockReturnValue(false),
    };
    service = new ToolsService(
      toolsRepo as unknown as Repository<Tool>,
      workspaceToolRepo as unknown as Repository<WorkspaceTool>,
      mockWorkersService().repo as any,
      mockRepo() as any,
      connectorRegistry as any,
    );
  });

  const row = { id: 'wt-pre', tool: subfinder, isEnabled: true };

  it('getInstalledTools lists it from its workspace_tools row, installed and ready', async () => {
    toolsRepo.find.mockResolvedValue([]);
    workspaceToolRepo.find.mockResolvedValue([row]);

    const { data } = await service.getInstalledTools({}, 'ws-001');

    // Only built-ins are added without a row.
    expect(toolsRepo.find).toHaveBeenCalledWith({
      where: { type: WorkerType.BUILT_IN },
    });
    expect(data).toEqual([
      expect.objectContaining({
        name: 'subfinder',
        isInstalled: true,
        isReady: true,
        agentTool: true,
        preinstalled: true,
      }),
    ]);
  });

  it('getAgentTools takes it from its workspace_tools row', async () => {
    workspaceToolRepo.find.mockResolvedValue([row]);
    toolsRepo.find.mockResolvedValue([subfinder]);

    const result = await service.getAgentTools('ws-001');

    expect(toolsRepo.find).toHaveBeenCalledTimes(1);
    expect(toolsRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: [{ type: WorkerType.BUILT_IN }, { id: In(['pre-1']) }],
      }),
    );
    expect(result).toEqual([
      expect.objectContaining({
        name: 'subfinder',
        isInstalled: true,
        isReady: true,
        agentTool: true,
        preinstalled: true,
      }),
    ]);
  });

  it('getToolById reports it installed and ready from its row, with no profile', async () => {
    toolsRepo.findOne.mockResolvedValue({ ...subfinder });
    workspaceToolRepo.findOne.mockResolvedValue(row);

    const tool = await service.getToolById('pre-1', 'ws-001');

    expect(tool).toEqual(
      expect.objectContaining({ isInstalled: true, isReady: true, preinstalled: true }),
    );
  });

  it('getToolByNames(isInstalled) has no by-slug branch for it', async () => {
    toolsRepo.find.mockResolvedValue([]);

    await service.getToolByNames({ names: ['subfinder'], isInstalled: true });

    const where = toolsRepo.find.mock.calls[0][0].where;
    expect(where).not.toContainEqual(
      expect.objectContaining({ type: WorkerType.CONNECTOR }),
    );
  });

  it('getToolByNames(isInstalled) counts only enabled rows of the given workspace', async () => {
    toolsRepo.find.mockResolvedValue([]);

    await service.getToolByNames({
      names: ['nuclei'],
      isInstalled: true,
      workspaceId: 'ws-001',
    });

    const where = toolsRepo.find.mock.calls[0][0].where;
    expect(where).toContainEqual({
      name: In(['nuclei']),
      workspaceTools: { workspace: { id: 'ws-001' }, isEnabled: true },
    });
  });

  it('getToolByNames(isInstalled) without a workspace returns built-ins only', async () => {
    toolsRepo.find.mockResolvedValue([]);

    await service.getToolByNames({ names: ['nuclei'], isInstalled: true });

    expect(toolsRepo.find.mock.calls[0][0].where).toEqual([
      { name: In(['nuclei']), type: WorkerType.BUILT_IN },
    ]);
  });

  // `agentTool` comes from the manifest alone; preinstalled only means installed.
  describe('without the manifest agentTool flag', () => {
    beforeEach(() => {
      preinstalled.agentTool = false;
    });

    it('getInstalledTools lists it as installed but not an agent tool', async () => {
      toolsRepo.find.mockResolvedValue([]);
      workspaceToolRepo.find.mockResolvedValue([row]);

      const { data } = await service.getInstalledTools({}, 'ws-001');

      expect(data).toEqual([
        expect.objectContaining({ name: 'subfinder', isInstalled: true, agentTool: false }),
      ]);
    });

    it('getAgentTools leaves it out', async () => {
      workspaceToolRepo.find.mockResolvedValue([row]);
      toolsRepo.find.mockResolvedValue([]);

      await service.getAgentTools('ws-001');

      expect(toolsRepo.find).toHaveBeenCalledTimes(1);
      expect(toolsRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: [{ type: WorkerType.BUILT_IN }, { id: In([]) }],
        }),
      );
    });

    it('the agentTool=true list filter leaves it out', async () => {
      toolsRepo.findAndCount.mockResolvedValue([[], 0]);
      workspaceToolRepo.find.mockResolvedValue([]);

      await service.getManyTools({ page: 1, limit: 10, agentTool: true } as any, 'ws-001');

      const where = toolsRepo.findAndCount.mock.calls[0][0].where;
      expect(where).toContainEqual({ name: In([]) });
    });
  });

  it('uninstallTool refuses it and keeps the row', async () => {
    workspaceToolRepo.findOne.mockResolvedValue(row);

    await expect(
      service.uninstallTool({ toolId: 'pre-1' }, 'ws-001'),
    ).rejects.toThrow('Preinstalled tools cannot be uninstalled.');
    expect(workspaceToolRepo.remove).not.toHaveBeenCalled();
  });

  it('onWorkspaceCreating installs every preinstalled connector in the new workspace, in its transaction', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };

    await service.onWorkspaceCreating({ workspaceId: 'ws-new', manager } as any);

    expect(manager.query).toHaveBeenCalledTimes(1);
    const [sql, params] = manager.query.mock.calls[0];
    expect(sql).toContain('INSERT INTO "workspace_tools"');
    expect(sql).toContain('ON CONFLICT ("toolId", "workspaceId") DO NOTHING');
    expect(params).toEqual([WorkerType.CONNECTOR, ['subfinder'], 'ws-new']);
  });

  it('onWorkspaceCreating writes nothing when no connector is preinstalled', async () => {
    preinstalled.preinstalled = false;
    const manager = { query: jest.fn() };

    await service.onWorkspaceCreating({ workspaceId: 'ws-new', manager } as any);

    expect(manager.query).not.toHaveBeenCalled();
  });
});

describe('installTool — concurrent installs', () => {
  let service: ToolsService;
  let toolsRepo: ReturnType<typeof mockRepo>;
  let workspaceToolRepo: ReturnType<typeof mockRepo>;
  const nuclei = makeTool({ id: 'tool-nuclei', name: 'nuclei' });

  beforeEach(() => {
    toolsRepo = mockRepo();
    workspaceToolRepo = mockRepo();
    toolsRepo.findOne.mockResolvedValue(nuclei);
    workspaceToolRepo.create.mockImplementation((row: unknown) => row);
    service = new ToolsService(
      toolsRepo as unknown as Repository<Tool>,
      workspaceToolRepo as unknown as Repository<WorkspaceTool>,
      mockWorkersService().repo as any,
      mockRepo() as any,
      {} as any,
    );
  });

  // The audit interceptor publishes `tool.installed` only for a resolved
  // call, so the loser must reject like a sequential second install.
  it('a concurrent install that loses the race fails like a second install', async () => {
    workspaceToolRepo.findOne
      .mockResolvedValueOnce(null) // pre-check: not installed yet
      .mockResolvedValueOnce({ id: 'wt-winner', tool: nuclei });
    workspaceToolRepo.save.mockRejectedValue(
      new QueryFailedError(
        'INSERT',
        [],
        Object.assign(new Error('duplicate key'), { code: '23505' }),
      ),
    );

    await expect(
      service.installTool({ toolId: 'tool-nuclei' }, 'ws-001'),
    ).rejects.toThrow(
      new InvalidInputError('Tool already installed in this workspace.'),
    );
  });

  it('still rethrows any other database error', async () => {
    workspaceToolRepo.findOne.mockResolvedValue(null);
    const boom = new QueryFailedError(
      'INSERT',
      [],
      Object.assign(new Error('fk'), { code: '23503' }),
    );
    workspaceToolRepo.save.mockRejectedValue(boom);

    await expect(
      service.installTool({ toolId: 'tool-nuclei' }, 'ws-001'),
    ).rejects.toBe(boom);
  });

  it('rejects a second install of an installed tool', async () => {
    workspaceToolRepo.findOne.mockResolvedValue({ id: 'wt-1' });

    await expect(
      service.installTool({ toolId: 'tool-nuclei' }, 'ws-001'),
    ).rejects.toThrow('Tool already installed in this workspace.');
  });
});

// A workspace created by an older core replica (no WORKSPACE_CREATING_EVENT
// handler) misses its preinstalled rows; the boot backfill alone would leave it
// so until the next deploy.
describe('ToolsService — periodic preinstalled backfill', () => {
  let service: ToolsService;
  let workspaceToolRepo: ReturnType<typeof mockRepo>;
  let held: boolean;

  beforeEach(() => {
    held = false;
    jest.spyOn(RedisLockService, 'current', 'get').mockReturnValue({
      withLock: jest.fn((_key: string, _ttl: number, fn: () => Promise<unknown>) =>
        held ? Promise.resolve(null) : fn(),
      ),
    } as unknown as RedisLockService);
    workspaceToolRepo = mockRepo();
    service = new ToolsService(
      mockRepo() as unknown as Repository<Tool>,
      workspaceToolRepo as unknown as Repository<WorkspaceTool>,
      mockWorkersService().repo as any,
      mockRepo() as any,
      {
        getAllConnectors: jest.fn().mockReturnValue([
          { slug: 'subfinder', preinstalled: true },
          { slug: 'nuclei' },
        ]),
      } as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('runs every 10 minutes', () => {
    expect(
      Reflect.getMetadata(
        'SCHEDULE_CRON_OPTIONS',
        ToolsService.prototype.backfillPreinstalledTools as object,
      ),
    ).toMatchObject({ cronTime: '*/10 * * * *' });
  });

  it('installs the preinstalled connectors in every workspace, idempotently', async () => {
    await service.backfillPreinstalledTools();

    const [sql, params] = workspaceToolRepo.manager.query.mock.calls[0];
    expect(sql).toContain('CROSS JOIN "workspaces"');
    expect(sql).toContain('ON CONFLICT ("toolId", "workspaceId") DO NOTHING');
    expect(params).toEqual([WorkerType.CONNECTOR, ['subfinder']]);
  });

  it('logs a failure instead of throwing', async () => {
    workspaceToolRepo.manager.query.mockRejectedValue(new Error('deadlock detected'));
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await expect(service.backfillPreinstalledTools()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('deadlock detected'));
  });

  it('does nothing while another replica holds the lock', async () => {
    held = true;

    await service.backfillPreinstalledTools();

    expect(workspaceToolRepo.manager.query).not.toHaveBeenCalled();
  });
});
