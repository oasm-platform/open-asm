
import * as fs from 'fs';
import * as path from 'path';
import type { Repository } from 'typeorm';
import {
  AgentsDefinitionsService,
  parseBuiltinAgentFile,
} from './agents.definitions';
import type { AgentDefinition } from './entities/agent-definition.entity';
import {
  AgentDefinitionMode,
  AgentDefinitionScope,
} from './enums/agent.enums';
import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import { AGENT_TOOL_CLASSES } from './agents.tools';
import { agentFunctionsOf } from './tools/agent-function';
import { currentToolName } from './tools/helpers';

const BUILTIN_DIR = path.join(__dirname, 'builtin-agents');

describe('parseBuiltinAgentFile', () => {
  it('parses frontmatter metadata and the prompt body', () => {
    const def = parseBuiltinAgentFile(
      '---\nname: retester\ntitle: Finding retest\ndescription: "Retest: one finding"\nmode: subagent\ntemperature: 0.2\nmaxSteps: 30\ntools: [a, b]\n---\n\n# Prompt\n',
    );
    expect(def).toMatchObject({
      id: 'builtin-retester',
      name: 'retester',
      title: 'Finding retest',
      description: 'Retest: one finding',
      mode: AgentDefinitionMode.SUBAGENT,
      scope: AgentDefinitionScope.BUILTIN,
      isBuiltin: true,
      canEdit: false,
      systemPrompt: '# Prompt',
      metadata: { temperature: 0.2, maxSteps: 30, tools: ['a', 'b'] },
    });
  });

  it('rejects a name that is not a slug', () => {
    expect(parseBuiltinAgentFile('---\nname: Bad Name\n---\nx')).toBeNull();
    expect(parseBuiltinAgentFile('no frontmatter')).toBeNull();
  });

  it('loads every shipped built-in agent', () => {
    const files = fs.readdirSync(BUILTIN_DIR).filter((f) => f.endsWith('.md'));
    const names = files.map((f) => {
      const def = parseBuiltinAgentFile(
        fs.readFileSync(path.join(BUILTIN_DIR, f), 'utf-8'),
      );
      expect(def).not.toBeNull();
      expect(def?.systemPrompt).not.toBe('');
      return def?.name;
    });
    expect(new Set(names).size).toBe(files.length);
    expect(names).toEqual(
      expect.arrayContaining([
        'pentest',
        'recon',
        'webapp-tester',
        'network-tester',
        'asset-analyst',
        'researcher',
        'exploit-verifier',
        'retester',
        'reporter',
        'goals',
        'exploration-worker',
      ]),
    );
  });

  it('ships none of the agents of the retired planner/intent engine', () => {
    const names = fs
      .readdirSync(BUILTIN_DIR)
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.replace(/\.md$/, ''));
    for (const gone of ['worker', 'planner', 'mainagent']) {
      expect(names).not.toContain(gone);
    }
  });

  it('lists only current tool names and shipped skills in built-in agents', () => {
    const shippedSkills = new Set(fs.readdirSync(path.join(__dirname, 'skills')));
    for (const file of fs.readdirSync(BUILTIN_DIR).filter((f) => f.endsWith('.md'))) {
      const def = parseBuiltinAgentFile(fs.readFileSync(path.join(BUILTIN_DIR, file), 'utf-8'));
      // An old name still works (RENAMED_TOOLS), but the file should say what runs.
      for (const tool of def?.metadata.tools ?? []) {
        expect({ file, tool: currentToolName(tool) }).toEqual({ file, tool });
      }
      for (const skill of def?.metadata.skills ?? []) {
        expect({ file, skill, shipped: shippedSkills.has(skill) }).toEqual({ file, skill, shipped: true });
      }
    }
  });
});

/** Every tool a built-in agent can name: the built-in classes and the per-run families */
const KNOWN_TOOLS = new Set(
  AGENT_TOOL_CLASSES.flatMap(agentFunctionsOf).map((f) => f.options.name),
);

/** Tools and words of the planner/intent engine and of the plan approval gate */
const RETIRED_TOOLS = [
  'formulate_plan',
  'append_step',
  'transition_step',
  'scrap_plan',
  'update_planner_todos',
  'get_intent_assets',
  'record_fact',
  'dispatch_intent',
  'list_intents',
  'cancel_intent',
  'wait_for_exploration',
  'steer_exploration',
];

const builtins = () =>
  fs
    .readdirSync(BUILTIN_DIR)
    .filter((f) => f.endsWith('.md'))
    .map((file) => ({
      file,
      def: parseBuiltinAgentFile(fs.readFileSync(path.join(BUILTIN_DIR, file), 'utf-8')),
    }));

describe('built-in agents and the orchestrator-driven exploration', () => {
  it('only declare tools that exist', () => {
    for (const { file, def } of builtins()) {
      for (const tool of def?.metadata.tools ?? []) {
        expect({ file, tool, known: KNOWN_TOOLS.has(tool) }).toEqual({ file, tool, known: true });
      }
    }
  });

  it('declare no plan or intent tool, and mention none in their prompt', () => {
    for (const { file, def } of builtins()) {
      const tools = def?.metadata.tools ?? [];
      for (const retired of RETIRED_TOOLS) {
        expect({ file, retired, declared: tools.includes(retired) }).toEqual({ file, retired, declared: false });
        expect({ file, retired, mentioned: def?.systemPrompt.includes(retired) }).toEqual({
          file,
          retired,
          mentioned: false,
        });
      }
      expect({ file, intents: /\bintents?\b/i.test(def?.systemPrompt ?? '') }).toEqual({ file, intents: false });
    }
  });

  it('give every subagent a way to dispatch nothing: no subagent or exploration control tool', () => {
    for (const { file, def } of builtins()) {
      if (def?.mode === AgentDefinitionMode.PRIMARY) continue;
      for (const control of ['dispatch_subagent', 'start_exploration', 'prove_goal', 'end_exploration', 'set_todos']) {
        expect({ file, control, declared: def?.metadata.tools?.includes(control) }).toEqual({
          file,
          control,
          declared: false,
        });
      }
    }
  });

  it.each(['recon', 'webapp-tester', 'network-tester', 'asset-analyst', 'researcher', 'exploration-worker'])(
    'teaches %s to hand back asset ids with its result',
    (name) => {
      const def = builtins().find((b) => b.def?.name === name)?.def;
      expect(def?.systemPrompt).toContain('submit_result');
      expect(def?.systemPrompt).toContain('asset_ids');
    },
  );

  it.each(['webapp-tester', 'network-tester', 'exploration-worker'])(
    'teaches %s the class, location and replay of a finding',
    (name) => {
      const def = builtins().find((b) => b.def?.name === name)?.def;
      for (const field of ['class', 'location', 'replay']) expect(def?.systemPrompt).toContain(field);
    },
  );

  it.each(['exploit-verifier', 'retester'])('teaches %s to answer with a verdict on a candidate id', (name) => {
    const def = builtins().find((b) => b.def?.name === name)?.def;
    expect(def?.systemPrompt).toContain('verdict');
    expect(def?.systemPrompt).toContain('candidate_id');
    expect(def?.systemPrompt).toContain('ruled_out');
  });

  it('lets only the verifiers register a finding, besides pentest and the generalist', () => {
    const withTool = builtins()
      .filter(({ def }) => def?.metadata.tools?.includes('propose_vulnerability'))
      .map(({ def }) => def?.name)
      .sort();
    expect(withTool).toEqual(['exploit-verifier', 'exploration-worker', 'pentest', 'retester']);
  });

  it('gives asset-analyst a step budget', () => {
    expect(builtins().find((b) => b.def?.name === 'asset-analyst')?.def?.metadata.maxSteps).toBe(100);
  });

  it('keeps the goals agent from writing todos', () => {
    const goals = builtins().find((b) => b.def?.name === 'goals')?.def;
    expect(goals?.systemPrompt).toMatch(/never write todos/i);
  });
});

describe('the generalist specialist', () => {
  const def = parseBuiltinAgentFile(
    fs.readFileSync(path.join(BUILTIN_DIR, 'exploration-worker.md'), 'utf-8'),
  );

  it('ships as a built-in subagent the orchestrator can pick when no other fits', () => {
    expect(def).toMatchObject({
      name: 'exploration-worker',
      mode: AgentDefinitionMode.SUBAGENT,
      isBuiltin: true,
    });
    expect(def?.description).toMatch(/no other specialist fits/i);
    expect(def?.description).not.toMatch(/do not dispatch/i);
  });

  it('declares the tools of a specialist and no way to dispatch more work', () => {
    const tools = def?.metadata.tools ?? [];
    expect(tools).toEqual(expect.arrayContaining(['propose_vulnerability', 'query_attack_surface']));
    for (const forbidden of ['dispatch_subagent', 'prove_goal', 'start_exploration']) {
      expect(tools).not.toContain(forbidden);
    }
  });
});

describe('AgentsDefinitionsService', () => {
  const repo = {
    exists: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn((row: Partial<AgentDefinition>) => row),
    save: jest.fn((row: Partial<AgentDefinition>) =>
      Promise.resolve({ id: 'id-1', ...row }),
    ),
    remove: jest.fn(),
  };
  const service = new AgentsDefinitionsService(
    repo as unknown as Repository<AgentDefinition>,
  );
  const dto = {
    name: 'my-agent',
    mode: AgentDefinitionMode.ALL,
    scope: AgentDefinitionScope.USER as const,
  };

  beforeEach(() => jest.clearAllMocks());

  it('reserves built-in names', async () => {
    await expect(
      service.create('ws', 'u1', { ...dto, name: 'pentest' }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(repo.exists).not.toHaveBeenCalled();
  });

  it('checks a personal name against workspace agents and own agents', async () => {
    repo.exists.mockResolvedValue(false);
    const created = await service.create('ws', 'u1', {
      ...dto,
      metadata: { temperature: 0.5, variant: undefined },
    });
    const { where } = repo.exists.mock.calls[0][0] as { where: object[] };
    expect(where).toEqual([
      { workspaceId: 'ws', name: 'my-agent', scope: AgentDefinitionScope.WORKSPACE },
      { workspaceId: 'ws', name: 'my-agent', createdBy: 'u1' },
    ]);
    expect(created).toMatchObject({
      createdBy: 'u1',
      canEdit: true,
      metadata: { temperature: 0.5 },
    });
    expect(created.metadata).not.toHaveProperty('variant');
  });

  it('checks a workspace name against every agent of the workspace', async () => {
    repo.exists.mockResolvedValue(true);
    await expect(
      service.create('ws', 'u1', { ...dto, scope: AgentDefinitionScope.WORKSPACE }),
    ).rejects.toBeInstanceOf(ConflictError);
    const { where } = repo.exists.mock.calls[0][0] as { where: object[] };
    expect(where).toEqual([{ workspaceId: 'ws', name: 'my-agent' }]);
  });

  it('lists built-in agents before custom ones', async () => {
    repo.find.mockResolvedValue([
      { id: 'c1', name: 'mine', createdBy: 'u1', metadata: {} },
    ]);
    const list = await service.list('ws', 'u1');
    expect(list[0].isBuiltin).toBe(true);
    expect(list.at(-1)).toMatchObject({ id: 'c1', isBuiltin: false, canEdit: true });
  });

  it('only lets the creator delete a custom agent', async () => {
    repo.findOne.mockResolvedValue(null);
    await expect(service.delete('ws', 'u2', 'c1')).rejects.toBeInstanceOf(NotFoundError,
    );
    expect(repo.findOne).toHaveBeenCalledWith({
      where: { id: 'c1', workspaceId: 'ws', createdBy: 'u2' },
    });
    await expect(
      service.delete('ws', 'u1', 'builtin-pentest'),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
