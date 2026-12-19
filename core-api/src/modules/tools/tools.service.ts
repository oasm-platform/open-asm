import { WORKER_TIMEOUT } from '@/common/constants/app.constants';
import { SortOrder } from '@/common/dtos/get-many-base.dto';
import { ToolCategory, WorkerScope, WorkerType } from '@/common/enums/enum';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { Injectable } from '@nestjs/common';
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
import { categorySpec, STRUCTURED_CONNECTOR_CATEGORIES } from './tool-categories';
import { DEFAULT_TOOL_TARGET_TYPES } from './tool-target-types';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';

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
   * @param structuredData Only workers advertising structured connector data,
   * the only ones job-dispatch gives subdomains/http_probe connector jobs.
   * @param live Only workers seen within WORKER_TIMEOUT; false counts every
   * registered worker, offline ones included.
   * @returns The number of BUILT_IN workers.
   */
  private async countBuiltInWorkers(
    workspaceId: string,
    nodeModeOnly = false,
    structuredData = false,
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
    if (structuredData) {
      query.andWhere('w."structuredConnectorData" = true');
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
    { structuredData = false }: { structuredData?: boolean } = {},
  ): Promise<boolean> {
    return (
      (await this.countBuiltInWorkers(workspaceId, true, structuredData, {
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

  /** A connector the manifest marks `preinstalled`: installed in every workspace. */
  private isPreinstalled(tool: Pick<Tool, 'name' | 'type'>): boolean {
    return (
      tool.type === WorkerType.CONNECTOR &&
      this.connectorRegistry.getConnector(tool.name)?.preinstalled === true
    );
  }

  /**
   * Every mode of the tool is a structured-data category, so only capable
   * workers can claim any of its jobs. A tool with another mode as well can
   * still run on the rest.
   */
  private needsStructuredData(tool: Pick<Tool, 'categories'>): boolean {
    const categories = tool.categories ?? [];
    return (
      categories.length > 0 &&
      categories.every((c) => STRUCTURED_CONNECTOR_CATEGORIES.includes(c.name))
    );
  }

  /** Built-ins and preinstalled connectors need no `workspace_tools` row and no profile. */
  private isAlwaysInstalled(tool: Pick<Tool, 'name' | 'type'>): boolean {
    return tool.type === WorkerType.BUILT_IN || this.isPreinstalled(tool);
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
      // (unique toolId+workspaceId): the tool is installed either way.
      if ((error as { code?: string })?.code !== '23505') throw error;
      const winner = await this.workspaceToolRepository.findOne({
        where: { tool: { id: dto.toolId }, workspace: { id: workspaceId } },
        relations: { tool: true },
      });
      if (!winner) throw error;
      return winner;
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

    // A preinstalled connector has no workspace_tools row to remove, so it is
    // checked by tool, not by row.
    const tool =
      existingEntry?.tool ??
      (await this.toolsRepository.findOne({ where: { id: dto.toolId } }));
    if (tool && this.isPreinstalled(tool)) {
      throw new InvalidInputError('Preinstalled tools cannot be uninstalled.');
    }
    if (!existingEntry) {
      throw new InvalidInputError('Tool is not installed in this workspace.');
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
    // The "built-in" listing also holds the preinstalled connectors: they were
    // built-ins and the console still presents them as such.
    const withPreinstalled =
      query.type === WorkerType.BUILT_IN && query.agentTool === undefined;
    if (query.type && !withPreinstalled) base.type = query.type;
    if (query.category) base.categories = hasCategory(query.category);
    if (query.providerId) base.provider = { id: query.providerId };

    const searchBranches = this.buildSearchBranches(query.search);
    const agentBranches: AgentToolWhere[] =
      query.agentTool === undefined
        ? [{}]
        : this.buildAgentToolWhere(query.agentTool, query.type);

    const typeBranches: FindOptionsWhere<Tool>[] = withPreinstalled
      ? [
          { type: WorkerType.BUILT_IN },
          { type: WorkerType.CONNECTOR, name: In(this.preinstalledSlugs()) },
        ]
      : [{}];

    const branches: FindOptionsWhere<Tool>[] = agentBranches.flatMap((agent) =>
      searchBranches.flatMap((search) =>
        typeBranches.map((typed) => ({
          ...base,
          ...typed,
          ...agent,
          ...search,
          // Both constrain the name (slugs vs. search pattern) → need both.
          ...((agent.name ?? typed.name) &&
            search.name && {
              name: And((agent.name ?? typed.name) as never, search.name),
            }),
        })),
      ),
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
      const structuredWorkersCount = data.some(
        (t) => this.isPreinstalled(t) && this.needsStructuredData(t),
      )
        ? await this.countBuiltInWorkers(workspaceId, true, true)
        : 0;

      const nonBuiltInIds = data
        .filter((t) => !this.isAlwaysInstalled(t) && t.id)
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

        // Built-in and preinstalled tools are always considered installed
        if (this.isAlwaysInstalled(tool)) {
          return {
            ...tool,
            isInstalled: true,
            preinstalled: this.isPreinstalled(tool),
            availableWorkersCount: !this.isPreinstalled(tool)
              ? builtInWorkersCount
              : this.needsStructuredData(tool)
                ? structuredWorkersCount
                : preinstalledWorkersCount,
            isReady: true,
          };
        }

        const workspaceTool = installedTools.find(
          (wt) => wt.tool.id === tool.id,
        );
        const isInstalled = !!workspaceTool?.isEnabled;
        return {
          ...tool,
          isInstalled,
          availableWorkersCount: workersCounts.get(tool.id) ?? 0,
        };
      });

      // Batch config-profile lookup for installed connectors (single query
      // with In-operator instead of one findOne per tool, #4)
      const installedConnectorIds = toolsWithInstalledFlag
        .filter(
          (tool) =>
            !this.isAlwaysInstalled(tool) && tool.isInstalled,
        )
        .map((tool) => tool.id)
        .filter((id): id is string => Boolean(id));
      const profileToolIds = await this.getProfileToolIds(
        workspaceId,
        installedConnectorIds,
      );

      const toolsWithProfiles = toolsWithInstalledFlag.map((tool) => {
        if (this.isAlwaysInstalled(tool) || !tool.isInstalled) {
          return tool;
        }
        const hasConfigProfile = profileToolIds.has(tool.id!);
        // Connector without a config schema needs no config → installed means ready.
        const needsConfig =
          this.connectorRegistry.getConnectorSchema(tool.name) !== null;
        return {
          ...tool,
          hasConfigProfile,
          isReady: needsConfig ? hasConfigProfile : true,
        };
      });

      return getManyResponse({
        query,
        data: toolsWithProfiles.map((tool) => ({
          ...tool,
          agentTool: this.isAgentTool(tool),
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
        (tool) => !this.isAlwaysInstalled(tool) && this.isAgentTool(tool),
      )
      .map((tool) => tool.id!)
      .filter(Boolean);

    // Preinstalled connectors have no workspace_tools row: add them by id, so
    // the `name` filter of a search cannot override their slug match.
    const preinstalledSlugs = this.connectorRegistry
      .getAllConnectors()
      .filter((entry) => entry.preinstalled === true && entry.agentTool === true)
      .map((entry) => entry.slug);
    if (preinstalledSlugs.length > 0) {
      const preinstalled = await this.toolsRepository.find({
        where: { type: WorkerType.CONNECTOR, name: In(preinstalledSlugs) },
        select: { id: true },
      });
      installedIds.push(...preinstalled.map((tool) => tool.id!));
    }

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
        .filter((tool) => !this.isAlwaysInstalled(tool))
        .map((tool) => tool.id!),
    );

    return tools.map((tool) => {
      if (this.isAlwaysInstalled(tool)) {
        return {
          ...tool,
          isInstalled: true,
          isReady: true,
          agentTool: true,
          preinstalled: this.isPreinstalled(tool),
        };
      }
      const hasConfigProfile = profileToolIds.has(tool.id!);
      // Connector without a config schema needs no config → installed means ready.
      const needsConfig =
        this.connectorRegistry.getConnectorSchema(tool.name) !== null;
      return {
        ...tool,
        isInstalled: true,
        hasConfigProfile,
        isReady: needsConfig ? hasConfigProfile : true,
        agentTool: true,
      };
    });
  }

  async getInstalledTools(dto: GetInstalledToolsDto, workspaceId?: string) {
    const categoryWhere = dto.category
      ? { categories: hasCategory(dto.category) }
      : {};
    const builtInTools = await this.toolsRepository.find({
      where: [
        { type: WorkerType.BUILT_IN, ...categoryWhere },
        {
          type: WorkerType.CONNECTOR,
          name: In(this.preinstalledSlugs()),
          ...categoryWhere,
        },
      ],
    });

    const workspaceTools = await this.workspaceToolRepository.find({
      where: {
        workspace: { id: workspaceId },
        ...(dto.category && { tool: { categories: hasCategory(dto.category) } }),
      },
      relations: ['tool'],
    });

    const installedTools = workspaceTools.map((wt) => wt.tool);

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
            .filter((tool) => !this.isAlwaysInstalled(tool))
            .map((tool) => tool.id!)
            .filter(Boolean),
        )
      : new Set<string>();

    const enrichedTools = combinedTools.map((tool) => {
      const agentTool = this.isAgentTool(tool);
      if (this.isAlwaysInstalled(tool)) {
        return {
          ...tool,
          isInstalled: true,
          isReady: true,
          agentTool,
          preinstalled: this.isPreinstalled(tool),
        };
      }
      const hasConfigProfile = workspaceId
        ? profileToolIds.has(tool.id!)
        : false;
      // Connector without a config schema needs no config → installed means ready.
      const needsConfig =
        this.connectorRegistry.getConnectorSchema(tool.name) !== null;
      return {
        ...tool,
        isInstalled: true,
        hasConfigProfile,
        isReady: needsConfig ? hasConfigProfile : true,
        agentTool,
      };
    });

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

    // Built-in and preinstalled tools are always installed and ready
    if (this.isAlwaysInstalled(tool)) {
      tool.isInstalled = true;
      tool.isReady = true;
      tool.preinstalled = this.isPreinstalled(tool);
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
      // Connector without a config schema needs no config → installed means ready.
      const needsConfig =
        this.connectorRegistry.getConnectorSchema(tool.name) !== null;
      tool.isReady = tool.isInstalled && (needsConfig ? hasConfigProfile : true);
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
   * Get tools by names.
   * @param {string[]} names - The names of the tools.
   * @returns {Promise<Tool[]>} The tools with the specified names.
   */
  public async getToolByNames({
    names,
    isInstalled = false,
  }: {
    names: string[];
    isInstalled?: boolean;
  }): Promise<Tool[]> {
    if (!isInstalled) {
      return await this.toolsRepository.find({
        where: {
          name: In(names),
        },
      });
    }

    const preinstalledSlugs = this.preinstalledSlugs();
    return await this.toolsRepository.find({
      where: [
        {
          name: In(names),
          type: WorkerType.BUILT_IN,
        },
        {
          name: In(names.filter((n) => preinstalledSlugs.includes(n))),
          type: WorkerType.CONNECTOR,
        },
        {
          workspaceTools: {
            tool: {
              name: In(names),
            },
          },
        },
      ],
    });
  }
}
