import type { Tool } from 'ai';
import { EventEmitter } from 'node:events';
import { agentFunctionsWith } from '../agents.tools.testing';
import { agentFunctionsOf } from './agent-function';
import { MAX_TODOS, TodoTools } from './todo.tools';
import type { TodoStatus } from '../entities/agent-conversation-todo.entity';

interface TodoRow {
  id: string;
  conversationId: string;
  content: string;
  status: TodoStatus;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Yields a few times, so that concurrent callers interleave at every await */
const tick = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/**
 * In-memory stand-in for Repository<AgentConversationTodo>. Its transaction
 * manager models the row lock of `findOne(AgentConversation, { lock })`: the
 * next transaction that asks for it waits until the holder has finished.
 */
function createTodoRepo() {
  let rows: TodoRow[] = [];
  let nextId = 1;
  let clock = 1;
  const matches = (row: TodoRow, where: Partial<TodoRow>) =>
    Object.entries(where).every(([k, v]) => row[k as keyof TodoRow] === v);
  const sorted = (list: TodoRow[], order?: Partial<Record<keyof TodoRow, 'ASC' | 'DESC'>>) => {
    const keys = Object.keys(order ?? { sortOrder: 'ASC' }) as Array<keyof TodoRow>;
    const compare = (a: TodoRow, b: TodoRow) => {
      for (const key of keys) {
        const x = a[key];
        const y = b[key];
        if (x === y) continue;
        const less = x instanceof Date && y instanceof Date ? x.getTime() < y.getTime() : x < y;
        return less ? -1 : 1;
      }
      return 0;
    };
    return [...list].sort(compare);
  };

  const repo = {
    get rows() {
      return sorted(rows, { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' });
    },
    // Copies, like a database read: a caller mutating one changes nothing until it writes
    find: jest.fn(async ({ where, order }: { where: Partial<TodoRow>; order?: Partial<Record<keyof TodoRow, 'ASC' | 'DESC'>> }) => {
      await tick();
      return sorted(rows.filter((r) => matches(r, where)), order).map((r) => ({ ...r }));
    }),
    count: jest.fn(async ({ where }: { where: Partial<TodoRow> }) => {
      await tick();
      return rows.filter((r) => matches(r, where)).length;
    }),
    create: jest.fn((v: Partial<TodoRow>) => ({ ...v }) as TodoRow),
    save: jest.fn(async (v: TodoRow | TodoRow[]) => {
      await tick();
      for (const row of Array.isArray(v) ? v : [v]) {
        row.id ??= `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
        row.createdAt ??= new Date(clock++);
        row.updatedAt = new Date();
        // Like TypeORM's save: update the row with this id, insert it when it is gone
        const stored = rows.find((r) => r.id === row.id);
        if (stored) Object.assign(stored, row);
        else rows.push(row);
      }
      return v;
    }),
    update: jest.fn(async (where: Partial<TodoRow>, set: Partial<TodoRow>) => {
      await tick();
      const hit = rows.filter((r) => matches(r, where));
      for (const row of hit) Object.assign(row, set, { updatedAt: new Date() });
      return { affected: hit.length };
    }),
    delete: jest.fn(async (where: Partial<TodoRow>) => {
      await tick();
      rows = rows.filter((r) => !matches(r, where));
    }),
  };
  let lockTail: Promise<void> = Promise.resolve();
  const manager = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => {
      let release: () => void = () => undefined;
      let held = false;
      const tx = {
        getRepository: () => repo,
        findOne: async (_entity: unknown, options?: { lock?: unknown }) => {
          if (options?.lock && !held) {
            const previous = lockTail;
            lockTail = new Promise<void>((resolve) => (release = resolve));
            held = true;
            await previous;
          }
          return { id: 'c1' };
        },
      };
      try {
        return await cb(tx);
      } finally {
        if (held) release();
      }
    }),
  };
  return Object.assign(repo, { manager });
}

type Result = {
  success: boolean;
  message?: string;
  goal?: string;
  todos?: Array<{ id: string; content: string; status: string; sortOrder: number }>;
  todo?: { id: string; content: string; status: string };
};

const call = (tool: Tool, input: unknown) =>
  (tool.execute as (input: unknown, options: unknown) => Promise<Result>)(input, {
    toolCallId: 't1',
    messages: [],
  });

function setup() {
  const repo = createTodoRepo();
  /** The conversation's metadata, as written by updateConversationMetadata */
  let metadata: Record<string, unknown> | null = null;
  const metadataManager = {
    findOne: jest.fn(() => Promise.resolve({ id: 'c1', metadata })),
    update: jest.fn((_entity: unknown, _where: unknown, set: { metadata: typeof metadata }) => {
      metadata = set.metadata;
      return Promise.resolve();
    }),
  };
  const conversationRepository = {
    update: jest.fn(() => Promise.resolve()),
    manager: { transaction: jest.fn((cb: (m: unknown) => Promise<unknown>) => cb(metadataManager)) },
  };
  const emitter = new EventEmitter();
  const emitted = jest.fn();
  emitter.on('todos-updated', emitted);
  const tools = (ctx: Record<string, unknown> = {}) =>
    agentFunctionsWith(
      TodoTools,
      { todoRepository: repo, approvals: {}, conversationRepository },
      { conversationId: 'c1', emitter, ...ctx },
    );
  return { repo, tools, emitted, metadata: () => metadata };
}

const texts = (n: number) => Array.from({ length: n }, (_, i) => `todo ${i + 1}`);

describe('who gets the todo tools', () => {
  it('gives the main agent set_todos, append_todo and transition_todo, under their new names only', () => {
    const names = Object.keys(setup().tools());
    expect(names).toEqual(expect.arrayContaining(['set_todos', 'append_todo', 'transition_todo']));
    for (const gone of ['transition_step', 'append_step', 'formulate_plan', 'scrap_plan']) {
      expect(names).not.toContain(gone);
    }
  });

  it('gives a subagent run none of them: it plans in its head and its notebook', () => {
    expect(Object.keys(setup().tools({ subagentId: 's1', agentName: 'pentest' }))).toEqual([]);
  });

  it('touches only the conversation own state, so none is gated or needs a permission key', () => {
    for (const { options } of agentFunctionsOf(TodoTools)) {
      expect(options.permissions).toBe('ungated');
      expect(options.gate).toBe('none');
    }
  });
});

describe('set_todos', () => {
  it('replaces the whole list, in order, all pending, and tells the stream', async () => {
    const { repo, tools, emitted } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['old a', 'old b'] });

    const result = await call(t.set_todos, { todos: ['Map the surface', 'Test the API', 'Report'] });

    expect(result.success).toBe(true);
    expect(repo.rows.map((r) => [r.content, r.status, r.sortOrder])).toEqual([
      ['Map the surface', 'pending', 0],
      ['Test the API', 'pending', 1],
      ['Report', 'pending', 2],
    ]);
    expect(result.todos).toHaveLength(3);
    expect(emitted).toHaveBeenLastCalledWith(
      [expect.objectContaining({ content: 'Map the surface', status: 'pending' }), expect.anything(), expect.anything()],
      undefined,
    );
  });

  it('swaps the list inside one transaction, so a failed insert never leaves no plan at all', async () => {
    const { repo, tools } = setup();
    await call(tools().set_todos, { todos: ['a'] });
    expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
  });

  it('accepts exactly ' + MAX_TODOS + ' todos', async () => {
    const { repo, tools } = setup();
    const result = await call(tools().set_todos, { todos: texts(MAX_TODOS) });
    expect(result.success).toBe(true);
    expect(repo.rows).toHaveLength(MAX_TODOS);
  });

  it('refuses more than ' + MAX_TODOS + ' and keeps the list it had', async () => {
    const { repo, tools, emitted } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['keep me'] });
    emitted.mockClear();

    const result = await call(t.set_todos, { todos: texts(MAX_TODOS + 1) });

    expect(result).toMatchObject({ success: false, message: expect.stringContaining(String(MAX_TODOS)) });
    expect(repo.rows.map((r) => r.content)).toEqual(['keep me']);
    expect(emitted).not.toHaveBeenCalled();
  });

  it('drops blank entries and refuses a list with nothing in it', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['  first ', '   ', 'second'] });
    expect(repo.rows.map((r) => r.content)).toEqual(['first', 'second']);

    await expect(call(t.set_todos, { todos: ['  ', ' '] })).resolves.toMatchObject({ success: false });
    expect(repo.rows).toHaveLength(2);
  });

  it('pins a corrected goal and sends it to the client with the list', async () => {
    const { tools, emitted, metadata } = setup();
    const result = await call(tools().set_todos, { goal: '  Map every admin panel  ', todos: ['scan'] });
    expect(result.goal).toBe('Map every admin panel');
    expect(metadata()).toMatchObject({ goal: 'Map every admin panel' });
    expect(emitted).toHaveBeenLastCalledWith(expect.any(Array), 'Map every admin panel');
  });

  it('needs no review: it never asks the user to approve the list', async () => {
    const { repo, tools, emitted } = setup();
    await expect(call(tools().set_todos, { todos: ['a'] })).resolves.toMatchObject({ success: true });
    expect(repo.rows).toHaveLength(1);
    expect(emitted).toHaveBeenCalledTimes(1);
  });

  it('has no plan gate left: the tool class has no approvals dependency and no plan tool', () => {
    expect(Object.keys(setup().tools()).sort()).toEqual(['append_todo', 'set_todos', 'transition_todo']);
    expect(Object.keys(new TodoTools({} as never, {} as never))).not.toContain('approvals');
  });
});

describe('append_todo', () => {
  it('adds a pending todo after the others and tells the stream', async () => {
    const { repo, tools, emitted } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['a', 'b'] });
    emitted.mockClear();

    const result = await call(t.append_todo, { content: 'verify the admin finding' });

    expect(result).toMatchObject({ success: true, todo: { content: 'verify the admin finding', status: 'pending' } });
    expect(repo.rows.map((r) => [r.content, r.sortOrder])).toEqual([
      ['a', 0],
      ['b', 1],
      ['verify the admin finding', 2],
    ]);
    expect(emitted).toHaveBeenCalledTimes(1);
  });

  it('works on an empty or finished list: there is no plan to review any more', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await expect(call(t.append_todo, { content: 'first' })).resolves.toMatchObject({ success: true });
    expect(repo.rows.map((r) => r.sortOrder)).toEqual([0]);
  });

  it('refuses the todo that would pass ' + MAX_TODOS, async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: texts(MAX_TODOS) });
    const result = await call(t.append_todo, { content: 'one too many' });
    expect(result).toMatchObject({ success: false, message: expect.stringContaining(String(MAX_TODOS)) });
    expect(repo.rows).toHaveLength(MAX_TODOS);
  });
});

describe('append_todo under concurrent calls', () => {
  it('lets exactly one of two parallel calls take the last free slot', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: texts(MAX_TODOS - 1) });

    const results = await Promise.all([
      call(t.append_todo, { content: 'racer a' }),
      call(t.append_todo, { content: 'racer b' }),
    ]);

    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(repo.rows).toHaveLength(MAX_TODOS);
  });

  it('gives parallel appends distinct, consecutive sortOrders', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['a'] });

    await Promise.all(['b', 'c', 'd'].map((content) => call(t.append_todo, { content })));

    expect(repo.rows.map((r) => r.sortOrder)).toEqual([0, 1, 2, 3]);
  });

  it('counts and inserts under the conversation lock, in one transaction', async () => {
    const { repo, tools } = setup();
    await call(tools().append_todo, { content: 'first' });
    expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
  });

  it('never leaves a gap or a duplicate when set_todos runs alongside appends', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['a', 'b'] });

    await Promise.all([
      call(t.append_todo, { content: 'x' }),
      call(t.set_todos, { todos: ['p', 'q', 'r'] }),
      call(t.append_todo, { content: 'y' }),
    ]);

    expect(repo.rows.map((r) => r.sortOrder)).toEqual(repo.rows.map((_, index) => index));
  });
});

describe('todo content', () => {
  const longText = (n: number) => 'x'.repeat(n);

  it('trims an appended todo', async () => {
    const { repo, tools } = setup();
    await call(tools().append_todo, { content: '  verify the finding \n' });
    expect(repo.rows.map((r) => r.content)).toEqual(['verify the finding']);
  });

  it('refuses a blank appended todo', async () => {
    const { repo, tools, emitted } = setup();
    await expect(call(tools().append_todo, { content: '   \t ' })).resolves.toMatchObject({ success: false });
    expect(repo.rows).toHaveLength(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it('accepts 500 characters and refuses 501 on append_todo', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await expect(call(t.append_todo, { content: longText(500) })).resolves.toMatchObject({ success: true });
    await expect(call(t.append_todo, { content: longText(501) })).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining('500'),
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('refuses a set_todos item over 500 characters and keeps the list it had', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['keep me'] });

    const result = await call(t.set_todos, { todos: ['fine', longText(501)] });

    expect(result).toMatchObject({ success: false, message: expect.stringContaining('500') });
    expect(repo.rows.map((r) => r.content)).toEqual(['keep me']);
  });

  it('accepts a set_todos item of exactly 500 characters', async () => {
    const { repo, tools } = setup();
    await expect(call(tools().set_todos, { todos: [longText(500)] })).resolves.toMatchObject({ success: true });
    expect(repo.rows).toHaveLength(1);
  });

  it('bounds an appended todo in the tool input schema too', () => {
    const { append_todo } = setup().tools() as unknown as Record<
      string,
      { inputSchema: { safeParse: (v: unknown) => { success: boolean } } }
    >;
    expect(append_todo.inputSchema.safeParse({ content: longText(501) }).success).toBe(false);
    expect(append_todo.inputSchema.safeParse({ content: '   ' }).success).toBe(false);
  });
});

describe('a run with no conversation', () => {
  it.each([
    ['set_todos', { todos: ['a'] }],
    ['append_todo', { content: 'a' }],
    ['transition_todo', { id: '99999999-9999-4999-8999-999999999999', status: 'in_progress' }],
  ])('refuses %s with a clear error instead of querying with an empty id', async (name, input) => {
    const { repo, tools } = setup();
    const result = await call(tools({ conversationId: undefined })[name], input);
    expect(result).toMatchObject({ error: expect.stringContaining('conversation') });
    expect(repo.find).not.toHaveBeenCalled();
    expect(repo.manager.transaction).not.toHaveBeenCalled();
  });
});

describe('todo order', () => {
  it('reads the list by sortOrder, then createdAt, then id', async () => {
    const { repo, tools } = setup();
    const t = tools();
    await call(t.set_todos, { todos: ['a'] });
    await call(t.append_todo, { content: 'b' });
    expect(repo.find).toHaveBeenCalledWith(
      expect.objectContaining({ order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' } }),
    );
  });

  it('breaks a sortOrder tie by creation time when it picks the todo to work on', async () => {
    const { repo, tools } = setup();
    const t = tools();
    // Saved newest first, as two racing appends could leave them
    await repo.save([
      { conversationId: 'c1', content: 'newer', status: 'pending', sortOrder: 0, createdAt: new Date(20) },
      { conversationId: 'c1', content: 'older', status: 'pending', sortOrder: 0, createdAt: new Date(10) },
    ] as TodoRow[]);
    const [older, newer] = repo.rows;
    expect(older.content).toBe('older');

    await expect(call(t.transition_todo, { id: newer.id, status: 'in_progress' })).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining('older'),
    });
    await expect(call(t.transition_todo, { id: older.id, status: 'in_progress' })).resolves.toMatchObject({ success: true });
  });
});

describe('transition_todo', () => {
  const started = async () => {
    const ctx = setup();
    const t = ctx.tools();
    await call(t.set_todos, { todos: ['first', 'second'] });
    const [first, second] = ctx.repo.rows;
    return { ...ctx, t, first, second };
  };

  it('moves a todo through in_progress and completed and tells the stream', async () => {
    const { t, first, repo, emitted } = await started();
    emitted.mockClear();
    await expect(call(t.transition_todo, { id: first.id, status: 'in_progress' })).resolves.toMatchObject({ success: true });
    await expect(call(t.transition_todo, { id: first.id, status: 'completed' })).resolves.toMatchObject({
      success: true,
      todo: { status: 'completed' },
    });
    expect(repo.rows[0].status).toBe('completed');
    expect(emitted).toHaveBeenCalledTimes(2);
  });

  it('starts the first unfinished todo only, in order', async () => {
    const { t, second } = await started();
    const result = await call(t.transition_todo, { id: second.id, status: 'in_progress' });
    expect(result).toMatchObject({ success: false, message: expect.stringContaining('REJECTED') });
  });

  it('completes or fails only a todo that is in progress', async () => {
    const { t, first } = await started();
    const result = await call(t.transition_todo, { id: first.id, status: 'completed' });
    expect(result).toMatchObject({ success: false, message: expect.stringContaining('in_progress') });
  });

  it('says so for a todo that does not exist', async () => {
    const { t } = await started();
    await expect(call(t.transition_todo, { id: '99999999-9999-4999-8999-999999999999', status: 'in_progress' })).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining('not found'),
    });
  });
});

describe('transition_todo under concurrent calls', () => {
  const started = async () => {
    const ctx = setup();
    const t = ctx.tools();
    await call(t.set_todos, { todos: ['first', 'second'] });
    const [first, second] = ctx.repo.rows;
    return { ...ctx, t, first, second };
  };

  it('reads, checks the order and writes under the conversation lock, in one transaction', async () => {
    const { repo, t, first } = await started();
    repo.manager.transaction.mockClear();

    await call(t.transition_todo, { id: first.id, status: 'in_progress' });

    expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
  });

  it('writes with an update scoped by id and conversation, never a save of the whole row', async () => {
    const { repo, t, first } = await started();
    repo.save.mockClear();

    await call(t.transition_todo, { id: first.id, status: 'in_progress' });

    expect(repo.update).toHaveBeenCalledWith({ id: first.id, conversationId: 'c1' }, { status: 'in_progress' });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('answers "not found" when the update touches no row', async () => {
    const { repo, t, first, emitted } = await started();
    repo.update.mockResolvedValueOnce({ affected: 0 });
    emitted.mockClear();

    const result = await call(t.transition_todo, { id: first.id, status: 'in_progress' });

    expect(result).toMatchObject({ success: false, message: `Todo "${first.id}" not found.` });
    expect(emitted).not.toHaveBeenCalled();
  });

  it.each([
    ['set_todos first', true],
    ['transition first', false],
  ])('never brings back a todo set_todos replaced in the same step (%s)', async (_name, replaceFirst) => {
    const { repo, t, first } = await started();
    const transition = () => call(t.transition_todo, { id: first.id, status: 'in_progress' });
    const replace = () => call(t.set_todos, { todos: ['x', 'y'] });

    const results = await Promise.all(replaceFirst ? [replace(), transition()] : [transition(), replace()]);

    expect(results.every((r) => r.success === true || r.message?.includes('not found'))).toBe(true);
    expect(repo.rows.map((r) => r.content)).toEqual(['x', 'y']);
    expect(repo.rows.map((r) => r.sortOrder)).toEqual([0, 1]);
  });

  it('lets only one of two parallel terminal transitions of the same todo through', async () => {
    const { t, first, repo } = await started();
    await call(t.transition_todo, { id: first.id, status: 'in_progress' });

    const results = await Promise.all([
      call(t.transition_todo, { id: first.id, status: 'completed' }),
      call(t.transition_todo, { id: first.id, status: 'failed' }),
    ]);

    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(results.find((r) => !r.success)?.message).toContain('REJECTED');
    expect(repo.rows[0].status).toBe(results[0].success ? 'completed' : 'failed');
  });

  it('never leaves two todos in progress when two starts and a completion run together', async () => {
    const { t, first, second, repo } = await started();
    await call(t.transition_todo, { id: first.id, status: 'in_progress' });

    await Promise.all([
      call(t.transition_todo, { id: first.id, status: 'completed' }),
      call(t.transition_todo, { id: second.id, status: 'in_progress' }),
      call(t.transition_todo, { id: second.id, status: 'in_progress' }),
    ]);

    expect(repo.rows.filter((r) => r.status === 'in_progress').length).toBeLessThanOrEqual(1);
  });
});
