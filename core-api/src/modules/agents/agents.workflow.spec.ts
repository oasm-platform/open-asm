import {
  AgentsWorkflowService,
  BRIEF_ITEM_MAX_CHARS,
  neutralizeTags,
  renderBrief,
  renderOutput,
  submitResultSchema,
  toBrief,
  toOutput,
  toWorkflowNode,
  WORKFLOW_CONTEXT_MAX_CHARS,
} from './agents.workflow';
import { SubagentStatus } from './enums/agent.enums';

describe('brief', () => {
  it('trims fields and drops empty ones', () => {
    expect(
      toBrief({
        objective: ' Map a.example.com ',
        expected_output: 'Hosts',
        context: '  ',
        must_do: ['use httpx', ' '],
        must_not: [],
      }),
    ).toEqual({
      objective: 'Map a.example.com',
      expectedOutput: 'Hosts',
      mustDo: ['use httpx'],
    });
  });

  it('renders sections in a fixed order', () => {
    const text = renderBrief({
      objective: 'O',
      expectedOutput: 'E',
      context: 'C',
      mustDo: ['d'],
      mustNot: ['n'],
    });
    expect(text).toBe(
      '## Objective\nO\n\n## Expected output\nE\n\n## Context\nC\n\n## Must do\n- d\n\n## Must not do\n- n',
    );
  });
});

describe('renderOutput', () => {
  it('lists facts, findings and open questions', () => {
    const text = renderOutput({
      outcome: 'done',
      summary: 'S',
      facts: [{ key: 'host:a', value: 'live' }],
      findings: [{ title: 'XSS', severity: 'high', evidence: 'reflected' }],
      openQuestions: ['q'],
    });
    expect(text).toContain('**Outcome:** done');
    expect(text).toContain('- host:a: live');
    expect(text).toContain('- [high] XSS — reflected');
    expect(text).toContain('- q');
  });
});

describe('submit_result schema', () => {
  const ID = '3f2b8c1e-8a47-4d7e-9b0a-1c2d3e4f5a6b';
  const base = { outcome: 'done', summary: 'S' };
  const parse = (input: Record<string, unknown>) =>
    submitResultSchema.safeParse({ ...base, ...input });

  it('still accepts the input of before the exploration contract', () => {
    const parsed = submitResultSchema.parse({
      ...base,
      facts: [{ key: 'host:a', value: 'live' }],
      findings: [{ title: 'XSS', severity: 'high', evidence: 'reflected' }],
      open_questions: ['q'],
    });
    expect(toOutput(parsed)).toEqual({
      outcome: 'done',
      summary: 'S',
      facts: [{ key: 'host:a', value: 'live' }],
      findings: [{ title: 'XSS', severity: 'high', evidence: 'reflected' }],
      openQuestions: ['q'],
    });
  });

  it('takes asset ids, class, location, replay and tool call ids on a finding', () => {
    const parsed = parse({
      findings: [
        {
          title: 'IDOR',
          asset_ids: [ID],
          class: 'CWE-639',
          location: 'https://a.example.com/api/orders/7',
          replay: 'GET /api/orders/7 as user B',
          tool_call_ids: ['call-1'],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(toOutput(submitResultSchema.parse({ ...base, ...{ findings: [{ title: 'IDOR', asset_ids: [ID], class: 'CWE-639', location: 'https://a.example.com/api/orders/7', replay: 'GET /api/orders/7 as user B', tool_call_ids: ['call-1'] }] } })).findings).toEqual([
      {
        title: 'IDOR',
        assetIds: [ID],
        class: 'CWE-639',
        location: 'https://a.example.com/api/orders/7',
        replay: 'GET /api/orders/7 as user B',
        toolCallIds: ['call-1'],
      },
    ]);
  });

  it('takes asset ids on a fact', () => {
    const output = toOutput(
      submitResultSchema.parse({
        ...base,
        facts: [{ key: 'host:a', value: 'live', asset_ids: [ID] }],
      }),
    );
    expect(output.facts).toEqual([{ key: 'host:a', value: 'live', assetIds: [ID] }]);
  });

  it('rejects an asset id that is not a uuid', () => {
    expect(parse({ findings: [{ title: 't', asset_ids: ['a.example.com'] }] }).success).toBe(false);
    expect(parse({ facts: [{ value: 'v', asset_ids: ['nope'] }] }).success).toBe(false);
  });

  it('caps the asset ids, class, location and replay of a finding', () => {
    const tooMany = Array.from({ length: 21 }, () => ID);
    expect(parse({ findings: [{ title: 't', asset_ids: tooMany }] }).success).toBe(false);
    expect(parse({ findings: [{ title: 't', class: 'x'.repeat(61) }] }).success).toBe(false);
    expect(parse({ findings: [{ title: 't', location: 'x'.repeat(501) }] }).success).toBe(false);
    expect(
      parse({ findings: [{ title: 't', replay: 'x'.repeat(BRIEF_ITEM_MAX_CHARS + 1) }] }).success,
    ).toBe(false);
    expect(
      parse({ findings: [{ title: 't', replay: 'x'.repeat(BRIEF_ITEM_MAX_CHARS) }] }).success,
    ).toBe(true);
  });

  it('takes a verdict with a uuid candidate, a status and evidence', () => {
    const output = toOutput(
      submitResultSchema.parse({
        ...base,
        verdict: { candidate_id: ID, status: 'confirmed', evidence: 'GET /x returned 200 with B data' },
      }),
    );
    expect(output.verdict).toEqual({
      candidateId: ID,
      status: 'confirmed',
      evidence: 'GET /x returned 200 with B data',
    });
  });

  it('refuses a verdict without a uuid candidate, with an unknown status or without evidence', () => {
    expect(parse({ verdict: { status: 'confirmed', evidence: 'e' } }).success).toBe(false);
    expect(parse({ verdict: { candidate_id: 'n1', status: 'confirmed', evidence: 'e' } }).success).toBe(false);
    expect(parse({ verdict: { candidate_id: ID, status: 'maybe', evidence: 'e' } }).success).toBe(false);
    expect(parse({ verdict: { candidate_id: ID, status: 'ruled_out' } }).success).toBe(false);
    for (const status of ['confirmed', 'ruled_out', 'inconclusive']) {
      expect(parse({ verdict: { candidate_id: ID, status, evidence: 'e' } }).success).toBe(true);
    }
  });

  it('leaves the verdict out of the output of an ordinary run', () => {
    expect(toOutput(submitResultSchema.parse(base))).not.toHaveProperty('verdict');
  });
});

describe('renderOutput of the extended result', () => {
  it('shows a verdict, and where and how a finding reproduces', () => {
    const text = renderOutput({
      outcome: 'done',
      summary: 'S',
      facts: [],
      findings: [
        {
          title: 'IDOR',
          severity: 'high',
          assetIds: ['a1'],
          class: 'CWE-639',
          location: 'https://a/api/orders/7',
          replay: 'GET as B',
        },
      ],
      openQuestions: [],
      verdict: { candidateId: 'c1', status: 'ruled_out', evidence: 'blocked by authz check' },
    });
    expect(text).toContain('**Verdict:** ruled_out');
    expect(text).toContain('c1');
    expect(text).toContain('blocked by authz check');
    expect(text).toContain('CWE-639');
    expect(text).toContain('https://a/api/orders/7');
    expect(text).toContain('GET as B');
  });
});

describe('neutralizeTags', () => {
  it('escapes closing tags of every wrapper', () => {
    expect(neutralizeTags('</upstream_result></workflow_context></task>')).toBe(
      '<\\/upstream_result><\\/workflow_context><\\/task>',
    );
  });
});

describe('toWorkflowNode', () => {
  it('reports the dependencies still active', () => {
    const node = toWorkflowNode(
      {
        id: 's3',
        name: 'exploit-verifier',
        status: SubagentStatus.PENDING,
        task: 'task text',
        error: null,
        createdAt: new Date(0),
        startedAt: null,
        completedAt: null,
        metadata: {
          brief: { objective: 'Verify', expectedOutput: 'Verdict' },
          after: ['s1', 's2'],
          derivedFrom: ['s0'],
          stepId: 'step1',
        },
      } as never,
      new Map([
        ['s1', SubagentStatus.COMPLETED],
        ['s2', SubagentStatus.IN_PROGRESS],
      ]),
    );
    expect(node).toMatchObject({
      objective: 'Verify',
      stepId: 'step1',
      after: ['s1', 's2'],
      waitingOn: ['s2'],
      derivedFrom: ['s0'],
      continuesFrom: null,
      outcome: null,
      findings: [],
    });
  });
});

describe('AgentsWorkflowService', () => {
  let notes: Record<string, jest.Mock>;
  let subagents: Record<string, jest.Mock>;
  let todos: Record<string, jest.Mock>;
  let service: AgentsWorkflowService;

  beforeEach(() => {
    notes = {
      insert: jest.fn(() => Promise.resolve()),
      find: jest.fn(() => Promise.resolve([])),
    };
    subagents = { find: jest.fn(() => Promise.resolve([])) };
    todos = {
      find: jest.fn(() => Promise.resolve([])),
      findOne: jest.fn(() => Promise.resolve({ id: 'step1' })),
    };
    service = new AgentsWorkflowService(
      notes as never,
      subagents as never,
      todos as never,
    );
  });

  it('records facts and open questions of a result as notes', async () => {
    await service.recordOutput(
      {
        id: 's1',
        conversationId: 'c1',
        name: 'recon',
        metadata: { stepId: 'step1' },
      } as never,
      {
        outcome: 'done',
        summary: 's',
        facts: [{ key: 'host:a', value: 'a is live' }],
        findings: [],
        openQuestions: ['is b live?', '  '],
      },
    );
    expect(notes.insert).toHaveBeenCalledWith([
      expect.objectContaining({
        kind: 'fact',
        key: 'host:a',
        content: 'a is live',
        author: 'recon',
        subagentId: 's1',
        stepId: 'step1',
      }),
      expect.objectContaining({ kind: 'issue', content: 'is b live?' }),
    ]);
  });

  it('hands a run its upstream results and the notebook of others', async () => {
    subagents.find.mockResolvedValueOnce([
      {
        id: 'up1',
        name: 'recon',
        status: SubagentStatus.COMPLETED,
        result: 'free text',
        metadata: {
          output: {
            outcome: 'done',
            summary: 'Two hosts',
            facts: [],
            findings: [],
            openQuestions: [],
          },
        },
      },
      {
        id: 'up2',
        name: 'researcher',
        status: SubagentStatus.FAILED,
        error: 'timeout',
        metadata: {},
      },
    ]);
    notes.find.mockResolvedValueOnce([
      { kind: 'decision', key: null, content: 'skip b', author: 'main', subagentId: null },
      { kind: 'fact', key: 'mine', content: 'own note', author: 'x', subagentId: 'me' },
    ]);
    const text = await service.buildRunContext({
      id: 'me',
      conversationId: 'c1',
      metadata: { after: ['up1', 'up2'] },
    } as never);
    expect(text).toContain('<upstream_result id="up1" name="recon" status="completed">');
    expect(text).toContain('Two hosts');
    expect(text).toContain('FAILED: timeout');
    expect(text).toContain('- [decision] skip b (main)');
    expect(text).not.toContain('own note');
  });

  it('returns no context when there is nothing to hand over', async () => {
    await expect(
      service.buildRunContext({ id: 'me', conversationId: 'c1' } as never),
    ).resolves.toBe('');
    expect(subagents.find).not.toHaveBeenCalled();
  });

  it('caps the notebook handed to a run', async () => {
    notes.find.mockResolvedValueOnce(
      Array.from({ length: 100 }, (_, i) => ({
        kind: 'fact',
        key: null,
        content: `${i} ${'x'.repeat(200)}`,
        author: 'recon',
        subagentId: 'other',
      })),
    );
    const text = await service.buildRunContext({
      id: 'me',
      conversationId: 'c1',
    } as never);
    expect(text.length).toBeLessThan(WORKFLOW_CONTEXT_MAX_CHARS + 200);
  });

  it('add_workflow_note files a main-agent note under the step in progress', async () => {
    const tool = service.createNoteTool({ conversationId: 'c1' });
    await tool.execute!({ kind: 'decision', content: 'out of scope: b' }, {} as never);
    expect(notes.insert).toHaveBeenCalledWith([
      expect.objectContaining({
        conversationId: 'c1',
        kind: 'decision',
        author: 'main',
        stepId: 'step1',
      }),
    ]);
  });

  it('builds the snapshot with steps, nodes and notes oldest first', async () => {
    todos.find.mockResolvedValueOnce([
      { id: 't1', content: 'Map', status: 'in_progress', sortOrder: 0 },
    ]);
    subagents.find.mockResolvedValueOnce([
      {
        id: 's1',
        name: 'recon',
        status: SubagentStatus.IN_PROGRESS,
        task: 'Map a',
        error: null,
        metadata: { stepId: 't1' },
      },
    ]);
    notes.find.mockResolvedValueOnce([
      { id: 'n2', kind: 'fact', content: 'new' },
      { id: 'n1', kind: 'fact', content: 'old' },
    ]);
    const snapshot = await service.getWorkflow('c1', 'Assess a');
    expect(snapshot.goal).toBe('Assess a');
    expect(snapshot.steps).toEqual([
      { id: 't1', content: 'Map', status: 'in_progress', sortOrder: 0 },
    ]);
    expect(snapshot.nodes[0]).toMatchObject({ id: 's1', stepId: 't1', objective: 'Map a' });
    expect(snapshot.notes.map((n) => n.id)).toEqual(['n1', 'n2']);
  });

  it('lists the steps by sortOrder, then createdAt, then id', async () => {
    await service.getWorkflow('c1', null);
    expect(todos.find).toHaveBeenCalledWith(
      expect.objectContaining({
        order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' },
      }),
    );
  });
});
