import { AgentApprovalMode, AgentMode } from '@/modules/agents/enums/agent.enums';
import { plainToInstance } from 'class-transformer';
import {
  getMetadataStorage,
  validate,
  type ValidationError,
} from 'class-validator';
import { randomUUID } from 'node:crypto';
import { AgentModeDto, GetAgentModesResponseDto } from './agent-mode.dto';
import { DecideCommandApprovalDto } from './command-approval.dto';
import {
  AgentTodoItemDto,
  CreateConversationDto,
  ConversationResponseDto,
  GetConversationsResponseDto,
  UpdateConversationDto,
} from './conversation.dto';
import {
  CreateLLMConfigDto,
  LLMConfigResponseDto,
  LLMConfigWithProviderDto,
  LLMProviderStatusDto,
  LLMProviderSupportedDto,
  ProviderModelDto,
  UpdateLLMConfigDto,
} from './llm-config.dto';
import {
  GetMessagesResponseDto,
  MessageResponseDto,
  SendMessageDto,
  ToolCallResponseDto,
} from './message.dto';
import {
  MCPConfigResponseDto,
  MCPServerConfigDto,
  MCPServerPingResponseDto,
  MCPServerResponseDto,
  ToggleMCPServerDto,
  UpsertMCPServerDto,
} from './mcp-config.dto';
import { CreateSkillDto, SkillResponseDto, ToggleSkillDto, UpdateSkillDto } from './skill.dto';
import { WorkspaceMemoryResponseDto } from './workspace-memory.dto';
import {
  AddExplorationHintDto,
  AnswerOperatorQuestionDto,
  ExplorationCountsDto,
  ExplorationCoverageCellDto,
  ExplorationCoverageMatrixDto,
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
  ExplorationSnapshotDto,
  ExplorationTaskDto,
  GetExplorationCoverageQueryDto,
  GetExplorationGraphQueryDto,
  StartExplorationDto,
} from './exploration.dto';
import { GetAgentHttpRequestsQueryDto } from '../http-requests/dto/agent-http-request.dto';
import {
  LLMProvider,
  ReasoningEffort,
  SearchProvider,
} from '../enums/agent.enums';
import {
  AGENT_INSTRUCTION_MAX_LENGTH,
  AGENT_MAX_STEPS,
  AGENT_MAX_TOKENS,
  AgentConfigResponseDto,
  AgentModelRefDto,
  AgentModelsConfigDto,
  AgentSearchProviderInputDto,
  AgentSearchProviderResponseDto,
  UpsertAgentConfigDto,
} from './agent-config.dto';

type DtoClass = abstract new (...args: never[]) => object;

const SWAGGER_MODEL_PROPERTIES = 'swagger/apiModelProperties';
const SWAGGER_MODEL_PROPERTIES_ARRAY = 'swagger/apiModelPropertiesArray';

const describedDtos: DtoClass[] = [
  AgentModeDto,
  GetAgentModesResponseDto,
  DecideCommandApprovalDto,
  AgentTodoItemDto,
  CreateConversationDto,
  UpdateConversationDto,
  ConversationResponseDto,
  GetConversationsResponseDto,
  SendMessageDto,
  ToolCallResponseDto,
  MessageResponseDto,
  GetMessagesResponseDto,
  LLMProviderSupportedDto,
  LLMProviderStatusDto,
  CreateLLMConfigDto,
  UpdateLLMConfigDto,
  LLMConfigResponseDto,
  ProviderModelDto,
  LLMConfigWithProviderDto,
  MCPServerConfigDto,
  MCPServerResponseDto,
  MCPConfigResponseDto,
  UpsertMCPServerDto,
  ToggleMCPServerDto,
  MCPServerPingResponseDto,
  CreateSkillDto,
  UpdateSkillDto,
  SkillResponseDto,
  ToggleSkillDto,
  WorkspaceMemoryResponseDto,
  AgentModelRefDto,
  AgentModelsConfigDto,
  AgentSearchProviderInputDto,
  AgentSearchProviderResponseDto,
  UpsertAgentConfigDto,
  AgentConfigResponseDto,
];

describe('Agent DTO validation', () => {
  it('rejects an empty message and unsupported provider', async () => {
    const dto = plainToInstance(SendMessageDto, {
      question: '   ',
      provider: 'unsupported',
      agentMode: AgentMode.AGENT,
      approvalMode: AgentApprovalMode.MANUAL,
    });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['question', 'provider']),
    );
  });

  it('requires an API key and validates the API URL', async () => {
    const dto = plainToInstance(CreateLLMConfigDto, {
      provider: LLMProvider.OPENAI,
      model: 'gpt-5',
      apiUrl: 'not-a-url',
    });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['apiKey', 'apiUrl']),
    );
  });

  it('validates agent config models, limits and search providers', async () => {
    const dto = plainToInstance(UpsertAgentConfigDto, {
      modelsConfig: {
        default: { llmConfigId: 'not-a-uuid', model: 'gpt-5' },
        small: { llmConfigId: randomUUID(), model: 'mini', contextWindow: 1.5 },
        subagents: [
          {
            llmConfigId: randomUUID(),
            model: 'x',
            maxOutputTokens: AGENT_MAX_TOKENS + 1,
            reasoningEffort: 'extreme',
          },
        ],
      },
      searchProviders: [
        { provider: 'bing' },
        { provider: SearchProvider.EXA, apiKey: '' },
      ],
      maxSteps: AGENT_MAX_STEPS + 1,
      instruction: 'x'.repeat(AGENT_INSTRUCTION_MAX_LENGTH + 1),
      defaultApprovalMode: 'sometimes',
    });

    // Nested failures only show up as children of their parent property
    const paths = (errs: ValidationError[], prefix = ''): string[] =>
      errs.flatMap((e) => {
        const path = prefix ? `${prefix}.${e.property}` : e.property;
        return [
          ...(e.constraints ? [path] : []),
          ...paths(e.children ?? [], path),
        ];
      });

    expect(paths(await validate(dto)).sort()).toEqual(
      [
        'defaultApprovalMode',
        'instruction',
        'maxSteps',
        'modelsConfig.default.llmConfigId',
        'modelsConfig.small.contextWindow',
        'modelsConfig.subagents.0.maxOutputTokens',
        'modelsConfig.subagents.0.reasoningEffort',
        'searchProviders.0.provider',
        'searchProviders.1.apiKey',
      ].sort(),
    );
  });

  it('accepts a partial agent config that clears fields with null', async () => {
    const dto = plainToInstance(UpsertAgentConfigDto, {
      modelsConfig: {
        default: { llmConfigId: randomUUID(), model: 'gpt-5' },
        subagents: [
          {
            llmConfigId: randomUUID(),
            model: 'mini',
            reasoningEffort: ReasoningEffort.LOW,
          },
        ],
      },
      searchProviders: [{ provider: SearchProvider.EXA, isDefault: true }],
      instruction: null,
      maxSteps: null,
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('accepts a valid LLM config without an explicit model', async () => {
    const dto = plainToInstance(CreateLLMConfigDto, {
      provider: LLMProvider.OPENROUTER,
      apiKey: 'sk-test',
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('validates MCP URLs, integer timeouts, and header values', async () => {
    const dto = plainToInstance(MCPServerConfigDto, {
      url: 'not-a-url',
      timeout: 1.5,
      headers: { authorization: 123 },
    });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['url', 'timeout', 'headers']),
    );
  });

  it('enforces persisted conversation and skill constraints', async () => {
    const conversation = plainToInstance(CreateConversationDto, {
      llmConfigId: randomUUID(),
      title: 'x'.repeat(501),
    });
    const skill = plainToInstance(CreateSkillDto, {
      name: '   ',
      description: '',
      content: '',
    });

    const [conversationErrors, skillErrors] = await Promise.all([
      validate(conversation),
      validate(skill),
    ]);

    expect(conversationErrors.map((error) => error.property)).toContain('title');
    expect(skillErrors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['name', 'description', 'content']),
    );
  });
});

describe('Agent DTO Swagger descriptions', () => {
  it.each(describedDtos.map((dto) => [dto.name, dto] as const))(
    '%s describes every documented property',
    (_name, dto) => {
      const properties =
        (Reflect.getMetadata(
          SWAGGER_MODEL_PROPERTIES_ARRAY,
          dto.prototype,
        ) as string[] | undefined) ?? [];

      expect(properties.length).toBeGreaterThan(0);

      for (const prefixedProperty of properties) {
        const property = prefixedProperty.slice(1);
        const metadata = Reflect.getMetadata(
          SWAGGER_MODEL_PROPERTIES,
          dto.prototype,
          property,
        ) as { description?: string } | undefined;

        if (!metadata?.description?.trim()) {
          throw new Error(
            `${dto.name}.${property} is missing a Swagger description`,
          );
        }
      }
    },
  );
});

describe('Agent DTO validation metadata', () => {
  it.each(describedDtos.map((dto) => [dto.name, dto] as const))(
    '%s validates every documented property',
    (_name, dto) => {
      const properties =
        (Reflect.getMetadata(
          SWAGGER_MODEL_PROPERTIES_ARRAY,
          dto.prototype,
        ) as string[] | undefined) ?? [];
      const validatedProperties = new Set(
        getMetadataStorage()
          .getTargetValidationMetadatas(dto, dto.name, true, false)
          .map((metadata) => metadata.propertyName),
      );

      for (const prefixedProperty of properties) {
        const property = prefixedProperty.slice(1);

        if (!validatedProperties.has(property)) {
          throw new Error(`${dto.name}.${property} is missing validation`);
        }
      }
    },
  );
});

describe('GetAgentHttpRequestsQueryDto', () => {
  const parse = async (query: Record<string, unknown>) => {
    const dto = plainToInstance(GetAgentHttpRequestsQueryDto, query);
    return { dto, errors: await validate(dto) };
  };

  it('reads statusCode as a comma list or a repeated key', async () => {
    const comma = await parse({ statusCode: '401, 403' });
    expect(comma.errors).toEqual([]);
    expect(comma.dto.statusCode).toEqual([401, 403]);
    const repeated = await parse({ statusCode: ['500', '502'] });
    expect(repeated.errors).toEqual([]);
    expect(repeated.dto.statusCode).toEqual([500, 502]);
  });

  it.each([['abc'], ['99'], ['600'], ['200,x'], [Array.from({ length: 21 }, () => '200').join(',')]])(
    'rejects statusCode %s',
    async (statusCode) => {
      const { errors } = await parse({ statusCode });
      expect(errors.map((e) => e.property)).toEqual(['statusCode']);
    },
  );

  it('trims path and caps its length', async () => {
    expect((await parse({ path: '  /admin ' })).dto.path).toBe('/admin');
    const { errors } = await parse({ path: `/${'a'.repeat(2048)}` });
    expect(errors.map((e) => e.property)).toEqual(['path']);
  });
});

describe('exploration DTOs', () => {
  const DUPLICATE_ASSET_ID = randomUUID();
  const check = async <T extends object>(cls: new () => T, plain: object) => {
    const dto = plainToInstance(cls, plain);
    return { dto, errors: (await validate(dto)).map((e) => e.property) };
  };

  it('starts with nothing at all, or a goal and a scope of uuids', async () => {
    expect((await check(StartExplorationDto, {})).errors).toEqual([]);
    expect((await check(StartExplorationDto, { goal: '  Find admin panels ', assetIds: [randomUUID()] })).dto.goal).toBe(
      'Find admin panels',
    );
  });

  it.each([
    [{ goal: 'abc' }, 'goal'],
    [{ goal: 'x'.repeat(501) }, 'goal'],
    [{ assetIds: ['not-a-uuid'] }, 'assetIds'],
    [{ assetIds: [DUPLICATE_ASSET_ID, DUPLICATE_ASSET_ID] }, 'assetIds'],
    [{ assetIds: Array.from({ length: 501 }, () => randomUUID()) }, 'assetIds'],
  ])('rejects the start %j', async (plain, property) => {
    expect((await check(StartExplorationDto, plain)).errors).toEqual([property]);
  });

  it('wants a hint with text, trimmed, and not a huge one', async () => {
    expect((await check(AddExplorationHintDto, { text: '  skip staging ' })).dto.text).toBe('skip staging');
    expect((await check(AddExplorationHintDto, { text: '   ' })).errors).toEqual(['text']);
    expect((await check(AddExplorationHintDto, { text: 'x'.repeat(2001) })).errors).toEqual(['text']);
    expect((await check(AddExplorationHintDto, {})).errors).toEqual(['text']);
  });

  it('wants an answer with text, and cuts nothing silently', async () => {
    // Kept as typed: the service trims it unless it is a secret
    expect((await check(AnswerOperatorQuestionDto, { answer: ' 482913 ' })).dto.answer).toBe(' 482913 ');
    expect((await check(AnswerOperatorQuestionDto, { answer: '' })).errors).toEqual(['answer']);
    expect((await check(AnswerOperatorQuestionDto, { answer: ' \t\n ' })).errors).toEqual(['answer']);
    expect((await check(AnswerOperatorQuestionDto, { answer: 'x'.repeat(2001) })).errors).toEqual(['answer']);
  });

  it('bounds the graph page', async () => {
    expect((await check(GetExplorationGraphQueryDto, { page: '2', limit: '200' })).dto).toMatchObject({ page: 2, limit: 200 });
    for (const plain of [{ page: '0' }, { limit: '201' }, { limit: '0' }, { page: 'x' }]) {
      expect((await check(GetExplorationGraphQueryDto, plain)).errors).toHaveLength(1);
    }
  });

  it('bounds the coverage page to 100 rows', async () => {
    expect((await check(GetExplorationCoverageQueryDto, {})).errors).toEqual([]);
    expect((await check(GetExplorationCoverageQueryDto, { page: '3', limit: '100' })).dto).toMatchObject({
      page: 3,
      limit: 100,
    });
    for (const plain of [{ page: '0' }, { limit: '101' }, { limit: '0' }, { limit: 'x' }]) {
      expect((await check(GetExplorationCoverageQueryDto, plain)).errors).toHaveLength(1);
    }
  });

  describe('response shape', () => {
    const swaggerProperties = (dto: DtoClass): string[] =>
      ((Reflect.getMetadata(SWAGGER_MODEL_PROPERTIES_ARRAY, dto.prototype) as string[] | undefined) ?? []).map((p) =>
        p.slice(1),
      );
    const swaggerOf = (dto: DtoClass, property: string) =>
      Reflect.getMetadata(SWAGGER_MODEL_PROPERTIES, dto.prototype, property) as { enum?: string[] } | undefined;

    it('describes a task without budget, usage, worker limit, planner state, intents, stagnation or frontier', () => {
      expect(swaggerProperties(ExplorationTaskDto).sort()).toEqual(
        ['id', 'status', 'endReason', 'goal', 'scopeSize', 'graphVersion', 'counts', 'coverage'].sort(),
      );
      expect(swaggerProperties(ExplorationCountsDto).sort()).toEqual(['candidates', 'facts', 'findings', 'hints']);
    });

    it('never offers budget_exhausted as a status, and the snapshot has no engine flag', () => {
      expect(swaggerOf(ExplorationTaskDto, 'status')?.enum).toEqual([
        'running',
        'proven',
        'exhausted',
        'stopped',
        'failed',
      ]);
      expect(swaggerProperties(ExplorationSnapshotDto).sort()).toEqual(['pendingQuestions', 'task']);
    });

    it('describes the graph with candidates, no intents, and the verifies edge', () => {
      expect(swaggerOf(ExplorationGraphNodeDto, 'kind')?.enum).toEqual(['goal', 'fact', 'candidate', 'finding', 'hint']);
      expect(swaggerOf(ExplorationGraphNodeDto, 'actor')?.enum).toEqual(['worker', 'operator', 'system']);
      expect(swaggerProperties(ExplorationGraphNodeDto)).toContain('subagentId');
      expect(swaggerOf(ExplorationGraphEdgeDto, 'kind')?.enum).toEqual(['yields', 'derived_from', 'proves', 'verifies']);
    });

    it('describes the coverage matrix by specialist and asset', () => {
      expect(swaggerProperties(ExplorationCoverageMatrixDto).sort()).toEqual(['page', 'rows', 'specialists', 'total']);
      expect(swaggerProperties(ExplorationCoverageCellDto).sort()).toEqual([
        'candidates',
        'facts',
        'findings',
        'specialist',
        'status',
      ]);
      expect(swaggerOf(ExplorationCoverageCellDto, 'status')?.enum).toEqual([
        'not_run',
        'running',
        'done',
        'partial',
        'blocked',
      ]);
    });
  });
});
