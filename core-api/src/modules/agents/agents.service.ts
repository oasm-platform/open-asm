import { OnEvent } from '@nestjs/event-emitter';
import {
  PROJECT_DELETING_EVENT,
  type ProjectDeletingEvent,
} from '@/modules/projects/projects.service';
import {
  GetManyBaseQueryParams,
  GetManyBaseResponseDto,
  SortOrder,
} from '@/common/dtos/get-many-base.dto';
import { WorkerScope } from '@/common/enums/enum';
import { AgentMode } from '@/modules/agents/enums/agent.enums';
import { encrypt } from '@/common/utils/encryption.util';
import {
  decryptWithDEK,
  encryptWithDEK,
} from '@/common/utils/workspace-encryption.util';
import { WorkerInstance } from '@/modules/workers/entities/worker.entity';
import { RemoteExecuteSubscribeService } from '@/modules/workers/remote-execute-subscribe.service';
import { WorkersService } from '@/modules/workers/workers.service';
import { RedisService } from '@/services/redis/redis.service';
import { WorkspaceEncryptionService } from '@/services/workspace-encryption/workspace-encryption.service';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { HttpService } from '@nestjs/axios';
import {
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { firstValueFrom } from 'rxjs';
import { In, Repository } from 'typeorm';
import { TODO_ORDER } from './agents.todo';
import { AgentsApprovalsService } from './agents.approvals';
import {
  AgentsConfigService,
  maskApiKey,
  withAgentConfig,
} from './agents.config';
import { AgentsMemoriesService } from './agents.memories';
import { AgentsModelsCatalogService } from './agents.models-catalog';
import { AgentsSubagentsService } from './agents.subagents';
import { AgentsWorkflowService } from './agents.workflow';
import type { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import type { WorkflowResponseDto } from './dto/workflow.dto';
import type {
  ConversationMetadataDto,
  SubagentDetailResponseDto,
  SubagentResponseDto,
} from './dto/conversation-stats.dto';
import { AgentModeDto, GetAgentModesResponseDto } from './dto/agent-mode.dto';
import {
  ConversationResponseDto,
  UpdateConversationDto,
} from './dto/conversation.dto';
import {
  CreateLLMConfigDto,
  LLMConfigResponseDto,
  LLMConfigWithProviderDto,
  LLMProviderStatusDto,
  LLMProviderSupportedDto,
  ProviderModelDto,
  UpdateLLMConfigDto,
} from './dto/llm-config.dto';
import {
  MCPConfigResponseDto,
  MCPServerConfigDto,
  MCPServerPingResponseDto,
  MCPServerResponseDto,
} from './dto/mcp-config.dto';
import { MessageResponseDto, ToolCallResponseDto } from './dto/message.dto';
import { WorkspaceMemoryResponseDto } from './dto/workspace-memory.dto';
import { AgentConversation } from './entities/agent-conversation.entity';
import { AgentConversationTodo } from './entities/agent-conversation-todo.entity';
import { AgentLLMConfig } from './entities/agent-llm-config.entity';
import { AgentMCPConfig } from './entities/agent-mcp-config.entity';
import { AgentMessage } from './entities/agent-message.entity';
import { AgentMessageToolCall } from './entities/tool-call.entity';
import { BrowserTools } from './tools/browser.tools';
import {
  type FetchedModel,
  getLLMProviderConfig,
  llmProviderSupported,
} from './llm-provider-supported';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';

/** The conversation's project as the API returns it; needs `project` loaded. */
function projectOf(
  conversation: AgentConversation,
): Pick<ConversationResponseDto, 'projectId' | 'project'> {
  const { project } = conversation;
  return {
    projectId: conversation.projectId ?? null,
    project: project
      ? { id: project.id, name: project.name, hexColor: project.hexColor }
      : null,
  };
}

/** Capability checks or browser closes run at once when chats are deleted in bulk. */
const CLOSE_BATCH = 20;

/** `fn` over `items`, CLOSE_BATCH at a time; a call that rejects yields undefined. */
async function inBatches<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<Array<R | undefined>> {
  const out: Array<R | undefined> = [];
  for (let i = 0; i < items.length; i += CLOSE_BATCH) {
    const settled = await Promise.allSettled(
      items.slice(i, i + CLOSE_BATCH).map(fn),
    );
    out.push(
      ...settled.map((r) => (r.status === 'fulfilled' ? r.value : undefined)),
    );
  }
  return out;
}

@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);

  constructor(
    @InjectRepository(AgentLLMConfig)
    private readonly llmConfigRepository: Repository<AgentLLMConfig>,
    @InjectRepository(AgentConversation)
    private readonly conversationRepository: Repository<AgentConversation>,
    @InjectRepository(AgentMessage)
    private readonly messageRepository: Repository<AgentMessage>,
    @InjectRepository(AgentMCPConfig)
    private readonly mcpConfigRepository: Repository<AgentMCPConfig>,
    @InjectRepository(AgentMessageToolCall)
    private readonly toolCallRepository: Repository<AgentMessageToolCall>,
    @InjectRepository(AgentConversationTodo)
    private readonly todoRepository: Repository<AgentConversationTodo>,
    private readonly workspaceEncryption: WorkspaceEncryptionService,
    private readonly redisService: RedisService,
    private readonly agentsMemories: AgentsMemoriesService,
    private readonly httpService: HttpService,
    private readonly workersService: WorkersService,
    private readonly remoteExecuteSubscribe: RemoteExecuteSubscribeService,
    private readonly approvals: AgentsApprovalsService,
    private readonly agentsConfig: AgentsConfigService,
    private readonly modelsCatalog: AgentsModelsCatalogService,
    private readonly subagents: AgentsSubagentsService,
    private readonly workflow: AgentsWorkflowService,
    private readonly browserTools: BrowserTools,
  ) {}

  private async getDefaultLLMConfigId(
    workspaceId: string,
    userId: string,
  ): Promise<string | undefined> {
    const config = await this.agentsConfig.find(workspaceId, userId);
    return config?.modelsConfig.default?.llmConfigId;
  }

  getAgentModes(): AgentModeDto[] {
    return [
      {
        id: AgentMode.ASK,
        name: 'Ask',
        description: 'Ask anything about security',
        color: '#6b7280',
        isAvailable: true,
      },
      {
        id: AgentMode.AGENT,
        name: 'Agent',
        description: 'Auto pentest, connect terminal, and more',
        color: '#3b82f6',
        isAvailable: true,
      },
    ];
  }

  async getAgentModesWithWorkers(
    workspaceId: string,
  ): Promise<GetAgentModesResponseDto> {
    const modes = this.getAgentModes();
    // This workspace's own workers and the global ones
    const workersResponse = await this.workersService.getWorkers(
      {
        page: 1,
        limit: 1000,
        sortBy: '"createdAt"',
        sortOrder: SortOrder.DESC,
        enabledAgentMode: true,
      },
      { agentWorkspaceId: workspaceId },
    );
    // Only workers that can run a command right now; the workspace's own
    // first, as the auto pick prefers them
    const workers = workersResponse.data
      .filter((w) => this.remoteExecuteSubscribe.isAgentReady(w.id, workspaceId))
      .sort(
      (a, b) =>
        Number(a.scope === WorkerScope.CLOUD) -
        Number(b.scope === WorkerScope.CLOUD),
    );
    return {
      modes,
      workers: workers.map((w) => ({
        id: w.id,
        name: w.name,
        scope: w.scope,
        os: w.os,
        ipAddress: w.ipAddress,
      })) as WorkerInstance[],
    };
  }

  private toLLMConfigResponse(
    config: AgentLLMConfig,
    dek: Buffer | null,
    defaultLLMConfigId: string | undefined,
  ): LLMConfigResponseDto {
    const apiKeyMasked = config.apiKey
      ? maskApiKey(decryptWithDEK(config.apiKey, dek))
      : '****';
    return {
      id: config.id,
      provider: config.provider,
      name: config.name,
      model: config.model,
      reasoningEffort: config.reasoningEffort ?? null,
      apiUrl: config.apiUrl,
      isPreferred: config.id === defaultLLMConfigId,
      apiKeyMasked,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    };
  }

  async createLLMConfig(
    dto: CreateLLMConfigDto,
    workspaceId: string,
    userId: string,
  ): Promise<LLMConfigResponseDto> {
    // Validate API key by fetching models
    const provider = getLLMProviderConfig(dto.provider);
    if (!provider) {
      throw new InvalidInputError(
        `Provider ${dto.provider} is not supported`,
      );
    }

    const models = await provider.fetchModels(dto.apiKey, dto.apiUrl);

    if (models.length === 0) {
      throw new InvalidInputError(
        `Cannot connect to ${provider.name}: invalid API key or unable to reach the provider. Please double-check your API key and try again.`,
      );
    }

    // Use first model from the list as default
    const defaultModel = models[0].id;

    if (!dto.apiKey) {
      dto.apiKey = 'not_set';
    }

    const dek = await this.workspaceEncryption.getDEK(workspaceId);
    const apiKey = dek ? encryptWithDEK(dto.apiKey, dek) : encrypt(dto.apiKey);

    const config = this.llmConfigRepository.create({
      workspaceId,
      userId,
      provider: dto.provider,
      name: dto.name,
      apiKey,
      model: dto.model || defaultModel,
      apiUrl: dto.apiUrl,
      createdBy: userId,
    });

    const saved = await this.llmConfigRepository.save(config);
    // The first connection becomes the default model
    let defaultLLMConfigId = await this.getDefaultLLMConfigId(
      workspaceId,
      userId,
    );
    if (!defaultLLMConfigId) {
      await this.agentsConfig.setDefaultModel(
        workspaceId,
        userId,
        saved.id,
        saved.model,
      );
      defaultLLMConfigId = saved.id;
    }
    return this.toLLMConfigResponse(saved, dek, defaultLLMConfigId);
  }

  async getLLMProvidersStatus(
    workspaceId: string,
    userId: string,
  ): Promise<LLMProviderStatusDto[]> {
    const configs = await this.llmConfigRepository.find({
      where: { workspaceId, userId },
    });

    const dek = await this.workspaceEncryption.getDEK(workspaceId);
    const defaultLLMConfigId = await this.getDefaultLLMConfigId(
      workspaceId,
      userId,
    );
    const configMap = new Map(
      configs.map((c) => [
        c.provider,
        this.toLLMConfigResponse(c, dek, defaultLLMConfigId),
      ]),
    );

    return llmProviderSupported.map((provider) => ({
      id: provider.id,
      name: provider.name,
      logo: provider.logo,
      isConnected: configMap.has(provider.id),
      config: configMap.get(provider.id) ?? null,
    }));
  }

  getProviders(): LLMProviderSupportedDto[] {
    return llmProviderSupported.map((p) => ({
      id: p.id,
      name: p.name,
      logo: p.logo,
      isAcceptCustomApiUrl: p.isAcceptCustomApiUrl ?? false,
    }));
  }

  async getConnectedProviders(
    workspaceId: string,
    userId: string,
  ): Promise<LLMConfigWithProviderDto[]> {
    const configs = await this.llmConfigRepository.find({
      where: { workspaceId, userId },
      order: { createdAt: 'ASC' },
    });

    const dek = await this.workspaceEncryption.getDEK(workspaceId);
    const defaultLLMConfigId = await this.getDefaultLLMConfigId(
      workspaceId,
      userId,
    );

    return configs.map((config) => {
      const providerMeta = llmProviderSupported.find(
        (p) => p.id === config.provider,
      );
      const apiKey = config.apiKey ? decryptWithDEK(config.apiKey, dek) : '';
      const apiKeyMasked = config.apiKey ? maskApiKey(apiKey) : '****';
      return {
        providerId: config.provider,
        providerName: providerMeta?.name ?? config.provider,
        logo: providerMeta?.logo,
        isConnected: true,
        configId: config.id,
        name: config.name,
        model: config.model,
        reasoningEffort: config.reasoningEffort ?? null,
        apiUrl: config.apiUrl,
        isPreferred: config.id === defaultLLMConfigId,
        apiKeyMasked,
        createdAt: config.createdAt,
        updatedAt: config.updatedAt,
        isAcceptCustomApiUrl: providerMeta?.isAcceptCustomApiUrl ?? false,
      };
    });
  }

  async updateLLMConfig(
    id: string,
    dto: UpdateLLMConfigDto,
    workspaceId: string,
    userId: string,
  ): Promise<LLMConfigResponseDto> {
    const config = await this.llmConfigRepository.findOne({
      where: { id, workspaceId, userId },
    });

    if (!config) {
      throw new NotFoundError('LLM config not found');
    }

    const dek = await this.workspaceEncryption.getDEK(workspaceId);
    if (dto.apiKey) {
      config.apiKey = dek
        ? encryptWithDEK(dto.apiKey, dek)
        : encrypt(dto.apiKey);
    }
    if (dto.provider !== undefined) config.provider = dto.provider;
    if (dto.model !== undefined) config.model = dto.model;
    if (dto.reasoningEffort !== undefined) {
      config.reasoningEffort = dto.reasoningEffort ?? null;
    }
    if (dto.apiUrl !== undefined) config.apiUrl = dto.apiUrl;

    const saved = await this.llmConfigRepository.save(config);
    // Picking a model on the default connection changes the default model
    let defaultLLMConfigId = await this.getDefaultLLMConfigId(
      workspaceId,
      userId,
    );
    if (
      dto.isPreferred ||
      (dto.model !== undefined && defaultLLMConfigId === saved.id)
    ) {
      await this.agentsConfig.setDefaultModel(
        workspaceId,
        userId,
        saved.id,
        saved.model,
      );
      defaultLLMConfigId = saved.id;
    }
    return this.toLLMConfigResponse(saved, dek, defaultLLMConfigId);
  }

  async deleteLLMConfig(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const config = await this.llmConfigRepository.findOne({
      where: { id, workspaceId, userId },
    });

    if (!config) {
      throw new NotFoundError('LLM config not found');
    }

    await this.llmConfigRepository.remove(config);
    await this.agentsConfig.removeLLMConfigRefs(workspaceId, userId, id);
  }

  async setPreferredLLMConfig(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<LLMConfigResponseDto> {
    const config = await this.llmConfigRepository.findOne({
      where: { id, workspaceId, userId },
    });

    if (!config) {
      throw new NotFoundError('LLM config not found');
    }

    await this.agentsConfig.setDefaultModel(
      workspaceId,
      userId,
      config.id,
      config.model,
    );
    const dek = await this.workspaceEncryption.getDEK(workspaceId);
    return this.toLLMConfigResponse(config, dek, config.id);
  }

  async getModelsForProvider(
    configId: string,
    workspaceId: string,
    userId: string,
  ): Promise<ProviderModelDto[]> {
    const cacheKey = `agents:models:${configId}`;

    const config = await this.llmConfigRepository.findOne({
      where: { id: configId, workspaceId, userId },
    });

    if (!config) {
      throw new NotFoundError('LLM config not found');
    }

    // Try to get from cache first
    // The cache keeps the provider's list; efforts come from the catalog
    const withEfforts = (models: FetchedModel[]): ProviderModelDto[] =>
      models.map((m) => ({
        id: m.id,
        name: m.name,
        reasoningEfforts: this.modelsCatalog.reasoningEfforts(
          config.provider,
          m.id,
        ),
      }));

    try {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        return withEfforts(JSON.parse(cached) as FetchedModel[]);
      }
    } catch (error) {
      this.logger.warn(`Failed to read from Redis cache: ${String(error)}`);
    }

    const provider = getLLMProviderConfig(config.provider);
    if (!provider) {
      return [];
    }

    const apiKey = await this.workspaceEncryption.decrypt(
      workspaceId,
      config.apiKey,
    );
    const models = await provider.fetchModels(apiKey, config.apiUrl);

    // Cache the result for 1 hour (3600 seconds)
    try {
      await this.redisService.setex(cacheKey, 3600, JSON.stringify(models));
    } catch (error) {
      this.logger.warn(`Failed to cache models in Redis: ${String(error)}`);
    }

    return withEfforts(models);
  }

  async getConversation(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<ConversationResponseDto> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
      relations: { project: true },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }

    const todoEntities = await this.todoRepository.find({
      where: { conversationId: id },
      order: TODO_ORDER,
    });
    const todos = todoEntities.map((t) => ({
      id: t.id,
      content: t.content,
      status: t.status,
      sortOrder: t.sortOrder,
      updatedAt: t.updatedAt.toISOString(),
    }));

    return {
      id: conversation.id,
      llmConfigId: conversation.llmConfigId,
      title: conversation.title,
      agentMode: conversation.agentMode,
      approvalMode: conversation.approvalMode,
      ...projectOf(conversation),
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      todos,
      summary: conversation.summary,
      workerId: conversation.workerId,
      metadata: await this.conversationMetadata(conversation),
      subagents: await this.subagents.listForConversation(id),
    };
  }

  /**
   * Stored metadata of the conversation; before its first turn finished (or
   * for older conversations) the model and window come from its connection.
   */
  private async conversationMetadata(
    conversation: AgentConversation,
  ): Promise<ConversationMetadataDto | null> {
    const stored = conversation.metadata ?? null;
    if (stored?.model) return stored;

    const llmConfig = await this.llmConfigRepository.findOne({
      where: {
        id: conversation.llmConfigId,
        workspaceId: conversation.workspaceId,
        userId: conversation.createdBy,
      },
    });
    if (!llmConfig) return stored;
    const resolved = withAgentConfig(
      llmConfig,
      await this.agentsConfig.find(
        conversation.workspaceId,
        conversation.createdBy,
      ),
    );
    const window = this.modelsCatalog.resolveWindow(resolved);
    return {
      ...(stored ?? {}),
      model: resolved.model,
      provider: resolved.provider,
      llmConfigId: resolved.id,
      contextWindow: window.tokens,
      contextWindowSource: window.source,
      catalogEstimated: window.estimated,
    };
  }

  async getConversationSubagents(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<SubagentResponseDto[]> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
      select: ['id'],
    });
    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }
    return this.subagents.listForConversation(id);
  }

  async getConversationSubagent(
    id: string,
    subagentId: string,
    workspaceId: string,
    userId: string,
  ): Promise<SubagentDetailResponseDto> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
      select: ['id'],
    });
    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }
    const detail = await this.subagents.getDetail(id, subagentId);
    if (!detail) {
      throw new NotFoundError('Subagent not found');
    }
    return detail;
  }

  /** Stops one pending or running subagent of the user's conversation. */
  async cancelConversationSubagent(
    id: string,
    subagentId: string,
    workspaceId: string,
    userId: string,
  ): Promise<DefaultMessageResponseDto> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
      select: ['id'],
    });
    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }
    const cancelled = await this.subagents.cancelOne(id, subagentId);
    if (!cancelled) {
      throw new InvalidInputError('The subagent is not pending or running');
    }
    return { message: 'Subagent cancelled' };
  }

  /** Plan steps, dispatched subagents with their links, and notebook. */
  async getConversationWorkflow(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<WorkflowResponseDto> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
      select: ['id', 'metadata'],
    });
    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }
    return this.workflow.getWorkflow(id, conversation.metadata?.goal ?? null);
  }

  async getConversations(
    workspaceId: string,
    userId: string,
    query?: GetManyBaseQueryParams,
  ): Promise<GetManyBaseResponseDto<ConversationResponseDto>> {
    const qb = this.conversationRepository
      .createQueryBuilder('conversation')
      .leftJoinAndSelect('conversation.project', 'project')
      .where('conversation.workspaceId = :workspaceId', { workspaceId })
      .andWhere('conversation.createdBy = :userId', { userId });

    if (query?.search) {
      qb.andWhere('conversation.title ILIKE :search', {
        search: `%${query.search}%`,
      });
    }

    const sortBy = query?.sortBy || 'createdAt';
    const sortOrder = query?.sortOrder || 'DESC';
    const page = query?.page || 1;
    const limit = query?.limit || 10;

    qb.orderBy(`conversation.${sortBy}`, sortOrder as 'ASC' | 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [conversations, total] = await qb.getManyAndCount();

    return getManyResponse({
      query: { ...query, page, limit },
      data: conversations.map((c) => ({
        id: c.id,
        llmConfigId: c.llmConfigId,
        title: c.title,
        agentMode: c.agentMode,
        approvalMode: c.approvalMode,
        ...projectOf(c),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
      total,
    });
  }

  async updateConversation(
    id: string,
    dto: UpdateConversationDto,
    workspaceId: string,
    userId: string,
  ): Promise<ConversationResponseDto> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
      relations: { project: true },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }

    if (dto.title !== undefined) {
      conversation.title = dto.title;
    }

    const saved = await this.conversationRepository.save(conversation);
    return {
      id: saved.id,
      llmConfigId: saved.llmConfigId,
      title: saved.title,
      agentMode: saved.agentMode,
      approvalMode: saved.approvalMode,
      ...projectOf(saved),
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
    };
  }

  async deleteConversation(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const conversation = await this.conversationRepository.findOne({
      where: { id, workspaceId, createdBy: userId },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }

    // Before the row goes: the close finds the worker through its pin
    if (conversation.workerId) {
      await this.browserTools.close(workspaceId, id);
    }
    await this.conversationRepository.remove(conversation);
    // The row is gone: a failing cleanup must not fail the delete or skip the rest
    await this.forgetConversations([id], workspaceId, userId);
  }

  async deleteAllConversations(
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const conversations = await this.conversationRepository.find({
      where: { workspaceId, createdBy: userId },
      select: ['id', 'workerId'],
    });
    if (conversations.length === 0) return;
    const ids = conversations.map((c) => c.id);
    // Before the rows go
    await this.closeMainBrowsers(workspaceId, conversations);
    // Only the chats read above: one created in between is left untouched
    await this.conversationRepository.delete({
      id: In(ids),
      workspaceId,
      createdBy: userId,
    });
    await this.forgetConversations(ids, workspaceId, userId);
  }

  /**
   * Closes the main agent's browser of chats deleted in bulk, from the pins
   * read with the rows: one capability check per distinct worker, then one
   * close per chat on it, CLOSE_BATCH at a time. Best effort: never throws.
   */
  private async closeMainBrowsers(
    workspaceId: string,
    conversations: ReadonlyArray<Pick<AgentConversation, 'id' | 'workerId'>>,
  ): Promise<void> {
    const byWorker = new Map<string, string[]>();
    for (const { id, workerId } of conversations) {
      if (workerId) byWorker.set(workerId, [...(byWorker.get(workerId) ?? []), id]);
    }
    const workers = [...byWorker.keys()];
    const capable = await inBatches(workers, (workerId) =>
      this.workersService.supportsObscuraBrowser(workerId).catch((err) => {
        this.logger.warn(
          `Browsers on worker ${workerId} not closed: its browser support could not be read: ${String(err)}`,
        );
        return false;
      }),
    );
    const closes = workers.flatMap((workerId, i) =>
      capable[i] === true
        ? (byWorker.get(workerId) ?? []).map((id) => ({ workerId, id }))
        : [],
    );
    await inBatches(closes, ({ workerId, id }) =>
      this.browserTools.closeOnWorker(workerId, workspaceId, id),
    );
  }

  /** Clears what lives outside the rows of deleted chats; every step runs and a failure is logged. */
  private async forgetConversations(
    ids: string[],
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const results = await Promise.allSettled([
      ...ids.map((id) => this.agentsMemories.stmClear(id)),
      this.approvals.forgetConversations(ids, workspaceId, userId),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn(
          `Could not forget a deleted chat of workspace ${workspaceId}: ${String(result.reason)}`,
        );
      }
    }
  }

  /**
   * A deleted project takes its chats with it (FK cascade); this forgets what
   * lives outside their rows, as deleting a chat does. Never blocks the delete.
   */
  @OnEvent(PROJECT_DELETING_EVENT, { promisify: true })
  async forgetProjectConversations({
    projectId,
    workspaceId,
  }: ProjectDeletingEvent): Promise<void> {
    try {
      const conversations = await this.conversationRepository.find({
        where: { projectId, workspaceId },
        select: ['id', 'createdBy', 'workerId'],
      });
      // Runs before the cascade
      await this.closeMainBrowsers(workspaceId, conversations);
      const byUser = new Map<string, string[]>();
      for (const c of conversations) {
        byUser.set(c.createdBy, [...(byUser.get(c.createdBy) ?? []), c.id]);
      }
      await Promise.all(
        conversations.map((c) => this.agentsMemories.stmClear(c.id)),
      );
      for (const [userId, ids] of byUser) {
        await this.approvals.forgetConversations(ids, workspaceId, userId);
      }
    } catch (error) {
      this.logger.warn(
        `Could not forget the chats of project ${projectId}: ${String(error)}`,
      );
    }
  }

  async getMessages(
    conversationId: string,
    workspaceId: string,
    userId: string,
    query?: GetManyBaseQueryParams,
  ): Promise<GetManyBaseResponseDto<MessageResponseDto>> {
    // Verify conversation belongs to workspace and current member
    const conversation = await this.conversationRepository.findOne({
      where: { id: conversationId, workspaceId, createdBy: userId },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }

    const limit = query?.limit || 10;
    const page = query?.page || 1;

    const qb = this.messageRepository
      .createQueryBuilder('message')
      .where('message.conversationId = :conversationId', { conversationId })
      .orderBy('message.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [messages, total] = await qb.getManyAndCount();

    // Batch load tool calls for all returned messages (1 query, avoids N+1)
    const messageIds = messages.map((m) => m.id);
    const toolCalls: AgentMessageToolCall[] =
      messageIds.length > 0
        ? await this.toolCallRepository.find({
            where: { messageId: In(messageIds) },
            order: { createdAt: 'ASC' },
          })
        : [];

    const toolCallsByMessageId = new Map<string, ToolCallResponseDto[]>();
    for (const tc of toolCalls) {
      const list = toolCallsByMessageId.get(tc.messageId) ?? [];
      list.push({
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        args: tc.args,
        result: tc.result,
        isError: tc.isError,
      });
      toolCallsByMessageId.set(tc.messageId, list);
    }

    return getManyResponse({
      query: { ...query, page, limit },
      data: messages.map((m) => ({
        id: m.id,
        conversationId: m.conversationId,
        role: m.role,
        content: m.content,
        messageType: m.messageType,
        metadata: m.metadata,
        parts: m.parts,
        toolCalls: toolCallsByMessageId.get(m.id) ?? [],
        createdAt: m.createdAt,
      })),
      total,
    });
  }

  async deleteMessage(
    conversationId: string,
    messageId: string,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    // Verify conversation belongs to the current member within the workspace
    const conversation = await this.conversationRepository.findOne({
      where: { id: conversationId, workspaceId, createdBy: userId },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation not found');
    }

    const message = await this.messageRepository.findOne({
      where: { id: messageId, conversationId },
    });

    if (!message) {
      throw new NotFoundError('Message not found');
    }

    await this.messageRepository.remove(message);
  }

  // ==========================================
  // MCP Config Methods
  // ==========================================

  private assertSafeMCPServerName(name: string): void {
    if (
      name === '__proto__' ||
      name === 'constructor' ||
      name === 'prototype'
    ) {
      throw new InvalidInputError('Invalid MCP server name');
    }
  }

  private isSafeUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      const hostname = parsed.hostname.toLowerCase();

      // Block common private/internal addresses (allowing localhost for local MCP servers)
      if (
        hostname === '169.254.169.254' || // AWS/Cloud metadata
        hostname.startsWith('10.') ||
        hostname.startsWith('192.168.')
      ) {
        return false;
      }

      // More thorough private IP check for 172.16.0.0/12
      if (hostname.startsWith('172.')) {
        const parts = hostname.split('.');
        if (parts.length === 4) {
          const secondPart = parseInt(parts[1], 10);
          if (secondPart >= 16 && secondPart <= 31) {
            return false;
          }
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  private async getOrCreateMCPConfig(
    workspaceId: string,
  ): Promise<AgentMCPConfig> {
    let config = await this.mcpConfigRepository.findOne({
      where: { workspaceId },
    });
    if (!config) {
      try {
        config = this.mcpConfigRepository.create({
          workspaceId,
          configJson: { mcpServers: {} },
        });
        config = await this.mcpConfigRepository.save(config);
      } catch (e) {
        // Handle race condition: if another request created it, find it
        config = await this.mcpConfigRepository.findOne({
          where: { workspaceId },
        });
        if (!config) throw e;
      }
    }
    return config;
  }

  async getMCPConfig(workspaceId: string): Promise<MCPConfigResponseDto> {
    const config = await this.getOrCreateMCPConfig(workspaceId);
    const servers: MCPServerResponseDto[] = Object.entries(
      config.configJson.mcpServers ?? {},
    ).map(([name, serverConfig]) => ({ name, ...serverConfig }));
    return { servers };
  }

  async upsertMCPServer(
    workspaceId: string,
    name: string,
    dto: MCPServerConfigDto,
  ): Promise<MCPServerResponseDto> {
    this.assertSafeMCPServerName(name);
    const config = await this.getOrCreateMCPConfig(workspaceId);

    const existing = config.configJson.mcpServers[name] ?? {};
    config.configJson.mcpServers[name] = {
      disabled: false,
      transport: 'sse',
      timeout: 60,
      sse_read_timeout: 300,
      allowed_tools: null,
      ...existing,
      ...dto,
    };

    await this.mcpConfigRepository.save(config);
    return { name, ...config.configJson.mcpServers[name] };
  }

  async deleteMCPServer(workspaceId: string, name: string): Promise<void> {
    this.assertSafeMCPServerName(name);
    const config = await this.getOrCreateMCPConfig(workspaceId);
    if (!config.configJson.mcpServers[name]) {
      throw new NotFoundError(`MCP server "${name}" not found`);
    }
    delete config.configJson.mcpServers[name];
    await this.mcpConfigRepository.save(config);
  }

  async toggleMCPServer(
    workspaceId: string,
    name: string,
    disabled: boolean,
  ): Promise<MCPServerResponseDto> {
    this.assertSafeMCPServerName(name);
    const config = await this.getOrCreateMCPConfig(workspaceId);
    if (!config.configJson.mcpServers[name]) {
      throw new NotFoundError(`MCP server "${name}" not found`);
    }
    config.configJson.mcpServers[name].disabled = disabled;
    await this.mcpConfigRepository.save(config);
    return { name, ...config.configJson.mcpServers[name] };
  }

  async pingMCPServer(
    workspaceId: string,
    name: string,
  ): Promise<MCPServerPingResponseDto> {
    this.assertSafeMCPServerName(name);
    const config = await this.getOrCreateMCPConfig(workspaceId);
    const server = config.configJson.mcpServers[name];
    if (!server) {
      throw new NotFoundError(`MCP server "${name}" not found`);
    }

    if (server.disabled) {
      return { status: 'offline' };
    }

    // stdio servers cannot be tested from the API
    if (!server.url) {
      return { status: 'unknown' };
    }

    if (!this.isSafeUrl(server.url)) {
      this.logger.warn(
        `Blocked potentially unsafe MCP ping URL: ${server.url}`,
      );
      return { status: 'offline' };
    }

    try {
      const start = Date.now();
      const headers: Record<string, string> = {
        Accept: 'text/event-stream,*/*',
      };
      if (server.headers) {
        Object.assign(headers, server.headers);
      }

      const res = await firstValueFrom(
        this.httpService.get(server.url, {
          headers,
          timeout: 5000,
          validateStatus: () => true, // Don't throw for non-2xx status
        }),
      );

      const latency = Date.now() - start;
      // Any HTTP response (even 4xx) means the server is reachable
      return { status: res.status < 500 ? 'online' : 'offline', latency };
    } catch {
      return { status: 'offline' };
    }
  }

  async getWorkspaceMemory(
    workspaceId: string,
    userId: string,
    query?: GetManyBaseQueryParams,
  ): Promise<GetManyBaseResponseDto<WorkspaceMemoryResponseDto>> {
    const page = query?.page || 1;
    const limit = query?.limit || 10;
    const sortBy = query?.sortBy || 'createdAt';
    const sortOrder = (query?.sortOrder || 'DESC') as 'ASC' | 'DESC';

    const { data, total } = await this.agentsMemories.ltmGetAllPaginated(
      workspaceId,
      userId,
      { page, limit, sortBy, sortOrder },
    );

    return getManyResponse({
      query: { ...query, page, limit },
      data: data.map((r) => ({
        id: r.id,
        workspaceId: r.workspaceId,
        userId: r.userId,
        content: r.content,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
      total,
    });
  }

  async deleteWorkspaceMemory(
    id: string,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    await this.agentsMemories.ltmDeleteById(id, workspaceId, userId);
  }
}
