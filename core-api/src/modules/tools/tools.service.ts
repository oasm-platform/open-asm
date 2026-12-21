import { WORKER_TIMEOUT } from '@/common/constants/app.constants';
import { SortOrder } from '@/common/dtos/get-many-base.dto';
import { ToolCategory, WorkerScope, WorkerType } from '@/common/enums/enum';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import type {
  FindOperator,
  FindOptionsWhere,
} from 'typeorm';
import { And, ILike, In, Not, Raw, Repository } from 'typeorm';
import { WorkerInstance } from '../workers/entities/worker.entity';
import { CreateToolDto } from './dto/create-tool.dto';
import { GetInstalledToolsDto } from './dto/get-installed-tools.dto';
import {
  InstallToolDto,
  UninstallToolResponseDto,
} from './dto/install-tool.dto';
import { ToolsQueryDto } from './dto/tools-query.dto';
import { AddToolToWorkspaceDto } from './dto/tools.dto';
import { Tool } from './entities/tools.entity';
import { ToolConfigProfile } from './entities/tool-config-profiles.entity';
import { WorkspaceTool } from './entities/workspace-tools.entity';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import {
  categorySpec,
  SINGLE_DATA_FROM_FINDINGS_CATEGORIES,
  STRUCTURED_CONNECTOR_CATEGORIES,
} from './tool-categories';
import { DEFAULT_TOOL_TARGET_TYPES } from './tool-target-types';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { isUniqueViolation } from '@/common/errors/error-checks';
import { OnEvent } from '@nestjs/event-emitter';
import {
  WORKSPACE_CREATING_EVENT,
  type WorkspaceCreatingEvent,
} from '../workspaces/workspace.events';
import { installPreinstalledTools } from './preinstalled-tools';
import { Lock } from '@/services/redis/lock.decorator';

/** `workers` column a worker's Join sets when it can run some connector categories. */
type ConnectorWorkerCapability =
  | 'structuredConnectorData'
  | 'singleDataFromFindings';

/** WHERE fragment: the tool declares `category` among its categories. */
const hasCategory = (category: ToolCategory) =>
  Raw((alias) => `${alias} @> :categoryFilter::jsonb`, {
    categoryFilter: JSON.stringify([{ name: category }]),
  });

/**
 * Parameters for "seen within the worker timeout". Offline workspace workers
 * keep their row for a token rejoin, so a row alone does not make a worker
 * available; a connected worker refreshes `lastSeenAt` well inside this window.
 */
const liveWorkersSince = () => ({
  liveSince: new Date(Date.now() - WORKER_TIMEOUT),
});

// Search input is trimmed and capped to keep ILIKE patterns cheap and bounded.
const MAX_SEARCH_LENGTH = 100;
// DTO-level default sortBy — treated as "not passed" so the legacy tools-list
// ordering (name ASC) is preserved when the client does not override it.
const DEFAULT_SORT_FIELD = 'createdAt';
// Whitelist of sortable columns; anything else falls back to the default order.
const ALLOWED_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'name',
  'category',
  'type',
] as const;

/** One OR-branch of the agentTool filter (see buildAgentToolWhere). */
type AgentToolWhere = {
  id?: FindOperator<string>;
  name?: FindOperator<string>;
  type?: WorkerType | FindOperator<WorkerType>;
};

/** One OR-branch of the search filter (see buildSearchBranches). */
type SearchWhere = {
  name?: FindOperator<string>;
  description?: FindOperator<string>;
};

@Injectable()
export class ToolsService {
  private readonly logger = new Logger(ToolsService.name);

  constructor(
    @InjectRepository(Tool)
    private readonly toolsRepository: Repository<Tool>,

    @InjectRepository(WorkspaceTool)
    private readonly workspaceToolRepository: Repository<WorkspaceTool>,



    // Read model: worker availability per tool. A direct read keeps tools
    // from depending on WorkersService, which depends on tools.
    @InjectRepository(WorkerInstance)
    private readonly workerRepository: Repository<WorkerInstance>,

    @InjectRepository(ToolConfigProfile)
    private readonly profilesRepo: Repository<ToolConfigProfile>,

    private readonly connectorRegistry: ConnectorRegistryService,
  ) {}

  /**
   * Count available BUILT_IN-type workers for a workspace.
   * All built-in tools share the same worker pool, so the count is computed
   * once per page instead of once per tool.
   * @param workspaceId The workspace ID to filter workspace-scoped workers.
   * @param nodeModeOnly Only node-mode workers: they alone run Docker
   * connectors (job-dispatch), so that is who can claim a preinstalled one.
   * @param capability Only workers whose Join advertised it: job-dispatch
   * gives subdomains/http_probe connector jobs only to workers with
   * structuredConnectorData, and screenshot ones only to workers with
   * singleDataFromFindings.
   * @param live Only workers seen within WORKER_TIMEOUT; false counts every
   * registered worker, offline ones included.
   * @returns The number of BUILT_IN workers.
   */
  private async countBuiltInWorkers(
    workspaceId: string,
    nodeModeOnly = false,
    capability?: ConnectorWorkerCapability,
    { live = true }: { live?: boolean } = {},
  ): Promise<number> {
    const query = this.workerRepository
      .createQueryBuilder('w')
      .where('(w."workspaceId" = :workspaceId OR w."scope" = :cloudScope)', {
        workspaceId,
        cloudScope: WorkerScope.CLOUD,
      })
      .andWhere('w.type = :type', { type: WorkerType.BUILT_IN });
    if (live) {
      query.andWhere('w."lastSeenAt" >= :liveSince', liveWorkersSince());
    }
    if (nodeModeOnly) {
      query.andWhere('w."runMode" = :nodeMode', { nodeMode: 'node' });
    }
    if (capability) {
      query.andWhere(`w."${capability}" = true`);
    }
    return query.getCount();
  }

  /**
   * Whether the workspace has a node-mode worker (its own or a cloud one) that
   * can claim connector jobs; job-dispatch gives connectors to no other worker.
   * Offline workers count: they keep their row, and a rebooting worker's
   * queue waits for it rather than failing.
   */
  async hasConnectorWorker(
    workspaceId: string,
    {
      structuredData = false,
      singleDataFromFindings = false,
    }: { structuredData?: boolean; singleDataFromFindings?: boolean } = {},
  ): Promise<boolean> {
    const capability = structuredData
      ? 'structuredConnectorData'
      : singleDataFromFindings
        ? 'singleDataFromFindings'
        : undefined;
    return (
      (await this.countBuiltInWorkers(workspaceId, true, capability, {
        live: false,
      })) > 0
    );
  }

  /**
   * Count available workers per tool id in a single grouped query.
   * Batch variant of the per-tool worker count (N+1): PROVIDER workers are
   * always CLOUD-scoped (see determineWorkerTypeAndScope), so they're
   * available globally regardless of per-workspace installation status.
   * @param workspaceId The workspace ID to filter workspace-scoped workers.
   * @param toolIds The tool ids to count workers for.
   * @returns Map of toolId → available worker count.
   */
  private async countAvailableWorkersBatch(
    workspaceId: string,
    toolIds: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (toolIds.length === 0) return counts;

    const rows: Array<{ toolId: string | null; count: string }> =
      await this.workerRepository
        .createQueryBuilder('w')
        .select('w."toolId"', 'toolId')
        .addSelect('COUNT(*)', 'count')
        .where('(w."workspaceId" = :workspaceId OR w."scope" = :cloudScope)', {
          workspaceId,
          cloudScope: WorkerScope.CLOUD,
        })
        .andWhere('w."toolId" IN (:...toolIds)', { toolIds })
        .andWhere('w."lastSeenAt" >= :liveSince', liveWorkersSince())
        .groupBy('w."toolId"')
        .getRawMany();

    for (const row of rows) {
      if (row.toolId) counts.set(row.toolId, Number(row.count));
    }
    return counts;
  }

  /**
   * Whether the tool counts as an AI agent tool. Built-in tools always do;
   * any other tool, preinstalled ones included, needs the `agentTool` flag on
   * its connector manifest entry.
   */
  private isAgentTool(tool: Pick<Tool, 'name' | 'type'>): boolean {
    return (
      tool.type === WorkerType.BUILT_IN ||
      this.connectorRegistry.getConnector(tool.name)?.agentTool === true
    );
  }

  /** The connector's manifest name; `undefined` for built-in and provider tools. */
  private displayName(tool: Pick<Tool, 'name' | 'type'>): string | undefined {
    if (tool.type !== WorkerType.CONNECTOR) return undefined;
    return this.connectorRegistry.getConnector(tool.name)?.name || undefined;
  }

  /**
   * A connector the manifest marks `preinstalled`: it gets a `workspace_tools`
   * row in every workspace (`installPreinstalledTools`), cannot be uninstalled
   * and needs no config profile to be ready.
   */
  private isPreinstalled(tool: Pick<Tool, 'name' | 'type'>): boolean {
    return (
      tool.type === WorkerType.CONNECTOR &&
      this.connectorRegistry.getConnector(tool.name)?.preinstalled === true
    );
  }

  /**
   * The worker capability every mode of the tool needs, so only workers with
   * it can claim any of its jobs. A tool with another mode as well can still
   * run on the rest, so it needs none.
   */
  private requiredCapability(
    tool: Pick<Tool, 'categories'>,
  ): ConnectorWorkerCapability | undefined {
    const categories = tool.categories ?? [];
    if (categories.length === 0) return undefined;
    if (categories.every((c) => STRUCTURED_CONNECTOR_CATEGORIES.includes(c.name))) {
      return 'structuredConnectorData';
    }
    if (
      categories.every((c) =>
        SINGLE_DATA_FROM_FINDINGS_CATEGORIES.includes(c.name),
      )
    ) {
      return 'singleDataFromFindings';
    }
    return undefined;
  }

  /**
   * Whether an installed connector is ready only with a config profile: it
   * declares a config schema and is not preinstalled (those run on defaults).
   */
  private needsProfile(tool: Pick<Tool, 'name' | 'type'>): boolean {
    return (
      !this.isPreinstalled(tool) &&
      this.connectorRegistry.getConnectorSchema(tool.name) !== null
    );
  }

  /** Readiness flags of a tool the workspace has installed. */
  private installedFlags(tool: Tool, profileToolIds: Set<string>) {
    if (tool.type === WorkerType.BUILT_IN) {
      return { isInstalled: true, isReady: true, preinstalled: false };
    }
    const hasConfigProfile = profileToolIds.has(tool.id!);
    return {
      isInstalled: true,
      hasConfigProfile,
      isReady: this.needsProfile(tool) ? hasConfigProfile : true,
      preinstalled: this.isPreinstalled(tool),
    };
  }

  /** Installs the preinstalled connectors in a workspace being created, in its transaction. */
  @OnEvent(WORKSPACE_CREATING_EVENT, { promisify: true, suppressErrors: false })
  async onWorkspaceCreating({ workspaceId, manager }: WorkspaceCreatingEvent): Promise<void> {
    await installPreinstalledTools(manager, this.preinstalledSlugs(), workspaceId);
  }

  /**
   * The boot backfill, repeated: a workspace created by an older core replica
   * during a rolling deploy has no preinstalled rows (that replica has no
   * WORKSPACE_CREATING_EVENT handler). Idempotent, one replica at a time.
   */
  @Cron('*/10 * * * *')
  @Lock('cron:preinstalled-tools-backfill', { ttl: 10 * 60 * 1000 })
  async backfillPreinstalledTools(): Promise<void> {
    try {
      await installPreinstalledTools(
        this.workspaceToolRepository.manager,
        this.preinstalledSlugs(),
      );
    } catch (error) {
      this.logger.error(
        `Preinstalled connector backfill failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private preinstalledSlugs(): string[] {
    return this.connectorRegistry
      .getAllConnectors()
      .filter((entry) => entry.preinstalled === true)
      .map((entry) => entry.slug);
  }

  /**
   * Where branches (OR-ed) for the agentTool filter — the query-side mirror of
   * isAgentTool. `type` is the caller's own type filter: a branch only pins
   * `type` where that cannot contradict it.
   */
  private buildAgentToolWhere(
    agentTool: boolean,
    type?: WorkerType,
  ): AgentToolWhere[] {
    const agentSlugs = this.connectorRegistry
      .getAllConnectors()
      .filter((entry) => entry.agentTool === true)
      .map((entry) => entry.slug);

    if (agentTool) {
      const byManifest: AgentToolWhere = { name: In(agentSlugs) };
      return type && type !== WorkerType.BUILT_IN
        ? [byManifest]
        : [{ type: WorkerType.BUILT_IN }, byManifest];
    }
    if (type === WorkerType.BUILT_IN) {
      // Every built-in is an agent tool → match nothing (In([]) renders 0=1).
      return [{ id: In([]) }];
    }
    return [
      {
        ...(!type && { type: Not(WorkerType.BUILT_IN) }),
        name: Not(In(agentSlugs)),
      },
    ];
  }

  /**
   * Checks whether at least one ToolConfigProfile exists for a workspace+tool pair.
   */
  async hasProfile(workspaceId: string, toolId: string): Promise<boolean> {
    const profile = await this.profilesRepo.findOne({
      where: {
        workspace: { id: workspaceId },
        tool: { id: toolId },
      },
    });
    return !!profile;
  }

  /**
   * Returns the set of tool ids that have at least one ToolConfigProfile
   * for the given workspace. Batch variant of hasProfile — a single query
   * with an In-operator instead of one findOne per tool (N+1, #4).
   */
  async getProfileToolIds(
    workspaceId: string,
    toolIds: string[],
  ): Promise<Set<string>> {
    if (!toolIds || toolIds.length === 0) return new Set<string>();
    const profiles = await this.profilesRepo.find({
      where: {
        workspace: { id: workspaceId },
        tool: { id: In(toolIds) },
      },
      relations: ['tool'],
    });
    return new Set(
      profiles
        .map((p) => p.tool.id)
        .filter((id): id is string => Boolean(id)),
    );
  }

  /**
   * Resolves the effective schema for a tool (connector or built-in).
   * Returns { schema, source } or throws if tool not found / unknown connector.
   */
  async getToolSchema(
    toolId: string,
    workspaceId?: string,
  ): Promise<{ schema: Record<string, unknown> | null; source: 'configSchema' | null }> {
    const tool = await this.getToolById(toolId, workspaceId);
    // Only an UNKNOWN connector slug (no registry entry at all) is an error.
    // A known connector that merely lacks a schema legitimately has no config.
    if (
      this.connectorRegistry.getConnector(tool.name) === null &&
      tool.type !== WorkerType.BUILT_IN
    ) {
      throw new InvalidInputError(
        `Unknown connector slug "${tool.name}"`,
      );
    }
    return this.connectorRegistry.getEffectiveSchema(tool.name);
  }

  /**
   * Add a tool to a workspace.
   * @throws BadRequestException if the tool already exists in this workspace.
   * @returns The newly created workspace-tool entry.
   */
  async addToolToWorkspace(
    dto: AddToolToWorkspaceDto,
    workspaceId: string,
  ): Promise<WorkspaceTool> {
    const existingEntry = await this.workspaceToolRepository.findOne({
      where: {
        tool: { id: dto.toolId },
        workspace: { id: workspaceId },
      },
    });

    if (existingEntry) {
      throw new InvalidInputError('Tool already exists in this workspace.');
    }

    const newWorkspaceTool = this.workspaceToolRepository.create({
      tool: { id: dto.toolId },
      workspace: { id: workspaceId },
    });
    return this.workspaceToolRepository.save(newWorkspaceTool);
  }

  /**
   * Install a tool to a workspace, checking for duplicates before insertion.
   * @throws BadRequestException if the tool already exists in this workspace.
   * @returns The newly created workspace-tool entry.
   */
  async installTool(
    dto: InstallToolDto,
    workspaceId: string,
  ): Promise<WorkspaceTool> {
    // Check if the tool already exists in this workspace
    const existingEntry = await this.workspaceToolRepository.findOne({
      where: {
        tool: { id: dto.toolId },
        workspace: { id: workspaceId },
      },
    });

    if (existingEntry) {
      throw new InvalidInputError(
        'Tool already installed in this workspace.',
      );
    }

    // Load the tool so a bad id is a 404 rather than an FK error, and so the
    // result carries the tool name for the `tool.installed` audit event.
    const tool = await this.toolsRepository.findOne({
      where: { id: dto.toolId },
    });
    if (!tool) {
      throw new NotFoundError(`Tool with ID "${dto.toolId}" not found.`);
    }

    const newWorkspaceTool = this.workspaceToolRepository.create({
      tool,
      workspace: { id: workspaceId },
    });
    try {
      return await this.workspaceToolRepository.save(newWorkspaceTool);
    } catch (error) {
      // A concurrent install passed the same pre-check and inserted first
      // (unique toolId+workspaceId). Fail like the sequential case, so only
      // the winner's call resolves and publishes `tool.installed`.
      if (isUniqueViolation(error)) {
        throw new InvalidInputError('Tool already installed in this workspace.');
      }
      throw error;
    }
  }

  /**
   * Uninstall a tool from a workspace by removing the record from workspace_tools table.
   * @param dto The uninstall tool data containing toolId and workspaceId.
   * @returns A boolean indicating success.
   */
  async uninstallTool(
    dto: InstallToolDto,
    workspaceId: string,
  ): Promise<UninstallToolResponseDto> {
    const existingEntry = await this.workspaceToolRepository.findOne({
      where: {
        tool: { id: dto.toolId },
        workspace: { id: workspaceId },
      },
      relations: { tool: true },
    });

    if (!existingEntry) {
      throw new InvalidInputError('Tool is not installed in this workspace.');
    }
    if (existingEntry.tool && this.isPreinstalled(existingEntry.tool)) {
      throw new InvalidInputError('Preinstalled tools cannot be uninstalled.');
    }

    // Remove the workspace_tools row AND cascade its ToolConfigProfile rows
    // atomically. There is no FK from profiles to workspace_tools, so the
    // profile cleanup must be explicit; doing both inside one transaction
    // keeps them atomic.
    await this.workspaceToolRepository.manager.transaction(async (manager) => {
      await manager.remove(existingEntry);
      await manager.delete(ToolConfigProfile, {
        workspace: { id: workspaceId },
        tool: { id: dto.toolId },
      });
    });

    return {
      message: 'Tool uninstalled successfully.',
      toolId: dto.toolId,
      toolName: existingEntry.tool?.name ?? '',
    };
  }

  /**
   * Get all built-in tools.
   * @returns An array of built-in tools.
   */
  async getBuiltInTools() {
    const data = await this.toolsRepository.find({
      where: {
        type: WorkerType.BUILT_IN,
      },
      order: {
        name: 'ASC',
      },
    });

    return {
      data,
    };
  }

  /**
   * OR-branches matching `search` in name OR description (ILIKE,
   * case-insensitive); a single empty branch when there is no search term.
   */
  private buildSearchBranches(search?: string): SearchWhere[] {
    const searchTerm = (search ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
    if (!searchTerm) return [{}];
    // Escape LIKE wildcards so user input is matched literally; ILike()
    // keeps the value parameterized (no SQL injection).
    const pattern = `%${searchTerm.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return [{ name: ILike(pattern) }, { description: ILike(pattern) }];
  }

  /**
   * Builds a TypeORM where clause for getManyTools.
   * When search is provided, creates an OR branch matching name OR description
   * (ILIKE, case-insensitive); agentTool adds its own OR branches. Every branch
   * is combined (AND) with type/category/provider filters.
   */
  private buildToolsWhere(
    query: ToolsQueryDto,
  ): FindOptionsWhere<Tool>[] | FindOptionsWhere<Tool> | undefined {
    const base: FindOptionsWhere<Tool> = {};
    if (query.type) base.type = query.type;
    if (query.category) base.categories = hasCategory(query.category);
    if (query.providerId) base.provider = { id: query.providerId };

    const searchBranches = this.buildSearchBranches(query.search);
    const agentBranches: AgentToolWhere[] =
      query.agentTool === undefined
        ? [{}]
        : this.buildAgentToolWhere(query.agentTool, query.type);

    // A renamed connector's old row is kept for its history but not listed
    // next to its replacement.
    const formerSlugs = this.connectorRegistry.getFormerSlugs();

    const branches: FindOptionsWhere<Tool>[] = agentBranches
      .flatMap((agent) =>
        searchBranches.map((search) => ({
          ...base,
          ...agent,
          ...search,
          // Both constrain the name (slugs vs. search pattern) → need both.
          ...(agent.name &&
            search.name && { name: And(agent.name, search.name) }),
        })),
      )
      .map((branch) =>
        formerSlugs.length === 0
          ? branch
          : {
              ...branch,
              name: branch.name
                ? And(Not(In(formerSlugs)), branch.name as FindOperator<string>)
                : Not(In(formerSlugs)),
            },
      );
    if (branches.length > 1) return branches;
    return Object.keys(branches[0]).length ? branches[0] : undefined;
  }

  /**
   * Builds a TypeORM order clause for getManyTools.
   * When sortBy/sortOrder are non-default and the field is whitelisted,
   * the client-specified sort is used; otherwise the legacy default (name ASC).
   */
  private buildToolsOrder(query: ToolsQueryDto): Record<string, 'ASC' | 'DESC'> {
    const isDefaultSort =
      (!query.sortBy || query.sortBy === DEFAULT_SORT_FIELD) &&
      (!query.sortOrder || query.sortOrder === SortOrder.ASC);
    if (
      !isDefaultSort &&
      query.sortBy &&
      (ALLOWED_SORT_FIELDS as readonly string[]).includes(query.sortBy)
    ) {
      return { [query.sortBy]: query.sortOrder ?? SortOrder.ASC };
    }
    return { name: 'ASC' };
  }

  /**
   * Retrieves a list of tools with pagination.
   * @param {ToolsQueryDto} query - The query parameters.
   * @param {string} [workspaceId] - Workspace whose installed tools are flagged.
   * @returns {Promise<GetManyBaseResponseDto<Tool>>} The tools.
   */
  async getManyTools(query: ToolsQueryDto, workspaceId?: string) {
    const { page, limit } = query;
    const skip = (page - 1) * limit;

    const where = this.buildToolsWhere(query);
    const order = this.buildToolsOrder(query);

    // If workspaceId is provided, we need to check which tools are installed
    if (workspaceId) {

      const [data, total] = await this.toolsRepository.findAndCount({
        where,
        take: limit,
        skip,
        order,
      });

      // Get installed tools for this workspace
      const installedTools = await this.workspaceToolRepository.find({
        where: {
          workspace: { id: workspaceId },
        },
        relations: ['tool'],
      });

      // Batch worker counts — one query for the shared built-in pool and one
      // grouped query for all connector/provider tools (replaces N+1).
      const builtInWorkersCount = data.some(
        (t) => t.type === WorkerType.BUILT_IN,
      )
        ? await this.countBuiltInWorkers(workspaceId)
        : 0;
      const preinstalledWorkersCount = data.some((t) => this.isPreinstalled(t))
        ? await this.countBuiltInWorkers(workspaceId, true)
        : 0;
      const capableWorkersCount = new Map<ConnectorWorkerCapability, number>();
      for (const t of data) {
        const capability = this.isPreinstalled(t)
          ? this.requiredCapability(t)
          : undefined;
        if (capability && !capableWorkersCount.has(capability)) {
          capableWorkersCount.set(
            capability,
            await this.countBuiltInWorkers(workspaceId, true, capability),
          );
        }
      }

      const nonBuiltInIds = data
        .filter((t) => t.type !== WorkerType.BUILT_IN && t.id)
        .map((t) => t.id!);
      const workersCounts = await this.countAvailableWorkersBatch(
        workspaceId,
        nonBuiltInIds,
      );

      // Add isInstalled flag and availableWorkersCount to each tool
      const toolsWithInstalledFlag = data.map((tool) => {
        // Skip tools without ID or type
        if (!tool.id || !tool.type) {
          return {
            ...tool,
            isInstalled: false,
            availableWorkersCount: 0,
          };
        }

        // Built-in tools are always considered installed
        if (tool.type === WorkerType.BUILT_IN) {
          return {
            ...tool,
            isInstalled: true,
            preinstalled: false,
            availableWorkersCount: builtInWorkersCount,
            isReady: true,
          };
        }

        const workspaceTool = installedTools.find(
          (wt) => wt.tool.id === tool.id,
        );
        const isInstalled = !!workspaceTool?.isEnabled;
        const preinstalled = this.isPreinstalled(tool);
        const capability = preinstalled
          ? this.requiredCapability(tool)
          : undefined;
        return {
          ...tool,
          isInstalled,
          preinstalled,
          availableWorkersCount: !preinstalled
            ? (workersCounts.get(tool.id) ?? 0)
            : capability
              ? (capableWorkersCount.get(capability) ?? 0)
              : preinstalledWorkersCount,
        };
      });

      // Batch config-profile lookup for installed connectors (single query
      // with In-operator instead of one findOne per tool, #4)
      const installedConnectorIds = toolsWithInstalledFlag
        .filter(
          (tool) => tool.type !== WorkerType.BUILT_IN && tool.isInstalled,
        )
        .map((tool) => tool.id)
        .filter((id): id is string => Boolean(id));
      const profileToolIds = await this.getProfileToolIds(
        workspaceId,
        installedConnectorIds,
      );

      const toolsWithProfiles = toolsWithInstalledFlag.map((tool) =>
        tool.isInstalled
          ? { ...tool, ...this.installedFlags(tool, profileToolIds) }
          : tool,
      );

      return getManyResponse({
        query,
        data: toolsWithProfiles.map((tool) => ({
          ...tool,
          agentTool: this.isAgentTool(tool),
          displayName: this.displayName(tool),
        })),
        total,
      });
    } else {
      // No workspaceId — simple paginated query
      const [data, total] = await this.toolsRepository.findAndCount({
        where,
        take: limit,
        skip,
        relations: {
          workspaceTools: true,
          provider: true,
        },
        order,
      });
      for (const tool of data) {
        tool.agentTool = this.isAgentTool(tool);
        tool.displayName = this.displayName(tool);
      }
      return getManyResponse({ query, data, total });
    }
  }

  /**
   * The AI agent tools usable in a workspace: every built-in tool plus the
   * agent-flagged connectors installed (and enabled) there. Connectors the
   * workspace has not installed are left out. `search` matches name or
   * description, as in getManyTools. Only the agent reads this, so it is a
   * plain array (no pagination), sorted by name.
   */
  async getAgentTools(workspaceId: string, search?: string) {
    const workspaceTools = await this.workspaceToolRepository.find({
      where: { workspace: { id: workspaceId }, isEnabled: true },
      relations: ['tool'],
    });
    const installedIds = workspaceTools
      .map((wt) => wt.tool)
      .filter(
        (tool) => tool.type !== WorkerType.BUILT_IN && this.isAgentTool(tool),
      )
      .map((tool) => tool.id!)
      .filter(Boolean);

    // Built-ins are always installed; In([]) renders 0=1 when none are.
    const agentBranches: AgentToolWhere[] = [
      { type: WorkerType.BUILT_IN },
      { id: In(installedIds) },
    ];
    const searchBranches = this.buildSearchBranches(search);
    const tools = await this.toolsRepository.find({
      where: agentBranches.flatMap((agent) =>
        searchBranches.map((branch) => ({ ...agent, ...branch })),
      ),
      order: { name: 'ASC' },
    });

    const profileToolIds = await this.getProfileToolIds(
      workspaceId,
      tools
        .filter((tool) => tool.type !== WorkerType.BUILT_IN)
        .map((tool) => tool.id!),
    );

    return tools.map((tool) => ({
      ...tool,
      ...this.installedFlags(tool, profileToolIds),
      agentTool: true,
    }));
  }

  async getInstalledTools(dto: GetInstalledToolsDto, workspaceId: string) {
    const categoryWhere = dto.category
      ? { categories: hasCategory(dto.category) }
      : {};
    const builtInTools = await this.toolsRepository.find({
      where: { type: WorkerType.BUILT_IN, ...categoryWhere },
    });

    // TypeORM drops `{ id: undefined }` and would read every workspace's rows.
    const workspaceTools = workspaceId
      ? await this.workspaceToolRepository.find({
          where: {
            workspace: { id: workspaceId },
            ...(dto.category && {
              tool: { categories: hasCategory(dto.category) },
            }),
          },
          relations: ['tool'],
        })
      : [];

    const installedTools = workspaceTools
      .map((wt) => wt.tool)
      .filter((tool) => !this.connectorRegistry.isFormerSlug(tool.name));

    // Combine built-in and workspace tools, ensuring no duplicates
    const combinedTools = [...builtInTools];
    installedTools.forEach((tool) => {
      if (!combinedTools.some((bt) => bt.id === tool.id)) {
        combinedTools.push(tool);
      }
    });

    // Enrich with readiness flags (batched profile lookup, #4)
    const profileToolIds = workspaceId
      ? await this.getProfileToolIds(
          workspaceId,
          combinedTools
            .filter((tool) => tool.type !== WorkerType.BUILT_IN)
            .map((tool) => tool.id!)
            .filter(Boolean),
        )
      : new Set<string>();

    const enrichedTools = combinedTools.map((tool) => ({
      ...tool,
      ...this.installedFlags(tool, profileToolIds),
      agentTool: this.isAgentTool(tool),
      displayName: this.displayName(tool),
    }));

    return {
      data: enrichedTools,
      total: enrichedTools.length,
    };
  }

  /**
   * Get a tool by its ID.
   * @param {string} id - The ID of the tool.
   * @param {string} workspaceId - Optional workspace ID to check if tool is installed.
   * @returns {Promise<Tool>} The tool with the specified ID.
   * @throws {NotFoundException} If no tool is found with the provided ID.
   */
  async getToolById(id: string, workspaceId?: string): Promise<Tool> {
    const tool = await this.toolsRepository.findOne({
      where: { id },
    });

    if (!tool) {
      throw new NotFoundError(`Tool with ID "${id}" not found.`);
    }

    tool.agentTool = this.isAgentTool(tool);
    tool.displayName = this.displayName(tool);

    tool.preinstalled = this.isPreinstalled(tool);

    // Built-in tools are always installed and ready
    if (tool.type === WorkerType.BUILT_IN) {
      tool.isInstalled = true;
      tool.isReady = true;
      return tool;
    }

    // If workspaceId is provided, check if the tool is installed in that workspace
    if (workspaceId) {
      const workspaceTool = await this.workspaceToolRepository.findOne({
        where: {
          tool: { id: tool.id },
          workspace: { id: workspaceId },
        },
      });

      // A disabled workspace tool is not installed, as in the tool listing.
      tool.isInstalled = !!workspaceTool?.isEnabled;

      // Add hasConfigProfile and isReady flags
      const hasConfigProfile = await this.hasProfile(workspaceId, tool.id!);
      tool.hasConfigProfile = hasConfigProfile;
      tool.isReady =
        tool.isInstalled && (this.needsProfile(tool) ? hasConfigProfile : true);
    } else {
      // Without workspaceId, profile status is unknown
      tool.hasConfigProfile = null;
      tool.isReady = false;
    }

    return tool;
  }

  /**
    * Create a new tool.
    * @param {CreateToolDto} dto - The tool creation data.
    * @returns {Promise<Tool>} The created tool.
    */
  async createTool(dto: CreateToolDto): Promise<Tool> {
    // Check if a tool with the same name + type already exists (unique is name+type since connector support)
    const existingTool = await this.toolsRepository.findOne({
      where: { name: dto.name, type: WorkerType.PROVIDER },
    });

    if (existingTool) {
      throw new InvalidInputError(
        `A tool with the name "${dto.name}" already exists.`,
      );
    }

    const tool = this.toolsRepository.create({
      name: dto.name,
      description: dto.description,
      categories: dto.categories.map((name) =>
        categorySpec(name, [...DEFAULT_TOOL_TARGET_TYPES]),
      ),
      // Set default values for other required fields
      type: WorkerType.PROVIDER, // or another appropriate default
      isOfficialSupport: false,
      version: dto.version,
      logoUrl: dto.logoUrl,
      provider: { id: dto.providerId },
    });

    return this.toolsRepository.save(tool);
  }

  /**
   * The tools with these names. With `isInstalled`, only the ones installed
   * (built-in, or an enabled `workspace_tools` row) in `workspaceId`; without
   * a workspace no connector counts as installed, so a missing id can never
   * borrow another workspace's install.
   */
  public async getToolByNames({
    names,
    isInstalled = false,
    workspaceId,
  }: {
    names: string[];
    isInstalled?: boolean;
    workspaceId?: string;
  }): Promise<Tool[]> {
    if (!isInstalled) {
      return await this.toolsRepository.find({
        where: {
          name: In(names),
        },
      });
    }

    const where: FindOptionsWhere<Tool>[] = [
      { name: In(names), type: WorkerType.BUILT_IN },
    ];
    if (workspaceId) {
      where.push({
        name: In(names),
        workspaceTools: { workspace: { id: workspaceId }, isEnabled: true },
      });
    }
    return await this.toolsRepository.find({ where });
  }
}
