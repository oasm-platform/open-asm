import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { z } from 'zod';

import { type AgentTodoItem, TODO_ORDER } from '../agents.todo';
import { AgentConversationTodo } from '../entities/agent-conversation-todo.entity';
import { AgentConversation } from '../entities/agent-conversation.entity';
import { updateConversationMetadata } from '../shared/conversation-metadata';
import { AgentFunction } from './agent-function';
import { failSoft } from './helpers';
import type { AgentFunctionBuildContext, AgentFunctionContext } from './types';

const logger = new Logger('AgentTool');

/** Longer lists are rarely followed through and bloat every system prompt. */
export const MAX_TODOS = 20;

/** A todo is an outcome in a sentence or two; the list goes into every system prompt. */
export const MAX_TODO_CHARS = 500;

/** The todo list is the main agent's: a subagent plans in its head and its notebook. */
const mainAgentOnly = (ctx: AgentFunctionBuildContext): boolean => !ctx.subagentId;

const noConversation = () => ({
  error: 'There is no conversation to keep a todo list in.',
});

const notFoundMessage = (id: string) => `Todo "${id}" not found.`;

const isActive = (todo: Pick<AgentConversationTodo, 'status'>) =>
  todo.status === 'pending' || todo.status === 'in_progress';

const toTodoItem = (todo: AgentConversationTodo): AgentTodoItem => ({
  id: todo.id,
  content: todo.content,
  status: todo.status,
  sortOrder: todo.sortOrder,
  updatedAt: todo.updatedAt.toISOString(),
});

/**
 * Tries to parse a string as a JSON array with fallback strategies.
 * Handles cases where LLM sends steps with invalid JSON escapes (e.g., \`)
 * that cause JSON.parse to fail.
 *
 * Strategy:
 * 1. Normal JSON.parse
 * 2. Sanitize invalid escapes and retry
 * 3. Regex extraction for ["...", "..."] patterns
 */
function tryParseJsonArray(str: string): string[] | null {
  // Strategy 1: Normal JSON.parse
  // Strategy 2: Sanitize invalid escapes and retry
  // Common issue: LLM sends \` which is not valid JSON
  for (const candidate of [str, str.replace(/\\`/g, '`')]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return Array.isArray(parsed) ? parsed.map((s) => String(s)) : null;
    } catch {
      // Fall through
    }
  }

  // Strategy 3: Regex extraction for ["...", "..."] pattern
  const trimmed = str.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let current = '';
  let inQuote = false;
  let escaped = false;

  for (const ch of inner) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (ch === ',' && !inQuote) {
      const trimmedItem = current.trim();
      if (trimmedItem) items.push(trimmedItem);
      current = '';
      continue;
    }
    current += ch;
  }
  const lastItem = current.trim();
  if (lastItem) items.push(lastItem);
  if (items.length === 0) return null;

  // Clean up escaped quotes in each item
  return items.map((s) => s.replace(/^"|"$/g, '').replace(/\\"/g, '"').trim());
}

function cleanStep(s: string): string {
  let cleaned = s.trim();
  // Remove surrounding quotes (single or double)
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  // Remove escaped quotes
  cleaned = cleaned.replace(/\\"/g, '"').replace(/\\'/g, "'");
  // Remove extra whitespace but preserve intentional newlines
  return cleaned.replace(/[ \t]+/g, ' ').trim();
}

/** Normalize todos: handle various formats AI might send */
function normalizeSteps(rawSteps: string[] | string): string[] {
  let stepsArray: unknown[] = [];

  if (typeof rawSteps === 'string') {
    const parsed = tryParseJsonArray(rawSteps);
    if (parsed) {
      stepsArray = parsed;
      logger.debug('[todos] Parsed from JSON string');
    } else {
      stepsArray = [rawSteps];
    }
  } else if (Array.isArray(rawSteps)) {
    const parsed =
      rawSteps.length === 1 && typeof rawSteps[0] === 'string'
        ? tryParseJsonArray(rawSteps[0])
        : null;
    if (parsed) {
      stepsArray = parsed;
      logger.debug('[todos] Parsed from nested JSON string');
    } else {
      stepsArray = rawSteps;
    }
  }

  const steps: string[] = [];
  for (const s of stepsArray) {
    if (typeof s === 'string') {
      const cleaned = cleanStep(s);
      if (!cleaned) continue;
      // Split by newline in case AI puts all steps in one string
      if (cleaned.includes('\n')) {
        steps.push(
          ...cleaned
            .split('\n')
            .map(cleanStep)
            .filter((l) => l.length > 0),
        );
      } else {
        steps.push(cleaned);
      }
    } else if (typeof s === 'object' && s !== null) {
      steps.push(JSON.stringify(s));
    } else if (s !== null && s !== undefined) {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      const cleaned = cleanStep(String(s));
      if (cleaned) steps.push(cleaned);
    }
  }
  return steps;
}

const setTodosInput = z.object({
  todos: z
    .array(z.string().min(1))
    .min(1)
    .describe(
      `The whole todo list, in order (at most ${MAX_TODOS}). Each is an outcome, not a command, in at most ${MAX_TODO_CHARS} characters.`,
    ),
  goal: z
    .string()
    .max(1000)
    .optional()
    .describe(
      'Optional: a corrected goal (outcome + success criterion). Omit to keep the current one.',
    ),
});

const transitionTodoInput = z.object({
  id: z.string().uuid().describe('Todo item ID'),
  status: z
    .enum(['pending', 'in_progress', 'completed', 'failed'])
    .describe('New status'),
});

const appendTodoInput = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(MAX_TODO_CHARS)
    .describe(`Todo content (at most ${MAX_TODO_CHARS} characters)`),
});

/**
 * Todo tools of the main agent: `set_todos`, `append_todo` and
 * `transition_todo` keep the list the user follows (it is also the step a
 * dispatched subagent serves). The list is context, not a permission: nothing
 * here asks the user to approve it and no other tool waits on it. They touch
 * only the conversation's own todos: ungated, and never offered to a subagent
 * run. The completions service offers them in Agent mode only. The list's goal
 * is pinned in the conversation metadata until it is replaced.
 */
@Injectable()
export class TodoTools {
  constructor(
    @InjectRepository(AgentConversationTodo)
    readonly todoRepository: Repository<AgentConversationTodo>,
    @InjectRepository(AgentConversation)
    readonly conversationRepository: Repository<AgentConversation>,
  ) {}

  /** The conversation's todos, as each tool reads and writes them. */
  private planOf(conversationId: string, ctx: AgentFunctionContext) {
    const { emitter } = ctx;
    const findTodos = () =>
      this.todoRepository.find({
        where: { conversationId },
        order: TODO_ORDER,
      });
    return {
      findTodos,
      pinGoal: (goal: string | null) =>
        updateConversationMetadata(
          this.conversationRepository.manager,
          conversationId,
          { goal },
        ),
      /** `goal` is sent only when it changed (null: unpinned) */
      emitTodos: async (goal?: string | null): Promise<void> => {
        if (emitter) {
          const todos = await findTodos();
          emitter.emit('todos-updated', todos.map(toTodoItem), goal);
        }
      },
    };
  }

  /**
   * Runs `work` in a transaction that holds the conversation's row lock. The
   * AI SDK runs the tool calls of a step concurrently, so a count-then-insert
   * (the cap, the next sortOrder) or a delete-then-insert (a replace) of two
   * calls would interleave without it.
   */
  private withListLock<T>(
    conversationId: string,
    work: (repo: Repository<AgentConversationTodo>) => Promise<T>,
  ): Promise<T> {
    return this.todoRepository.manager.transaction(async (manager) => {
      const conversation = await manager.findOne(AgentConversation, {
        where: { id: conversationId },
        select: ['id'],
        lock: { mode: 'pessimistic_write' },
      });
      if (!conversation) throw new Error('Conversation not found');
      return work(manager.getRepository(AgentConversationTodo));
    });
  }

  /** Replaces the conversation's todos by `contents` in one transaction */
  private async replaceTodos(conversationId: string, contents: string[]) {
    // A failed insert must not leave the conversation with no list at all
    await this.withListLock(conversationId, async (repo) => {
      await repo.delete({ conversationId });
      await repo.save(
        contents.map((content, index) =>
          repo.create({
            conversationId,
            content,
            status: 'pending' as const,
            sortOrder: index,
          }),
        ),
      );
    });
  }

  @AgentFunction({
    name: 'set_todos',
    description: [
      `Set the todo list: what you will do, as short outcomes (the user follows it; a subagent you dispatch serves the todo in progress). It REPLACES the whole list, so use it to plan at the start and to re-plan when the picture changed. At most ${MAX_TODOS}; merge related work. Params: todos (string[]); goal (string, OPTIONAL: only to correct the pinned goal).`,
      'Output: success, message, goal, todos (with ids).',
    ],
    inputSchema: setTodosInput,
    permissions: 'ungated',
    gate: 'none',
    available: mainAgentOnly,
  })
  async setTodos(
    params: z.infer<typeof setTodosInput>,
    ctx: AgentFunctionContext,
  ) {
    const { conversationId } = ctx;
    if (!conversationId) return noConversation();
    const { findTodos, pinGoal } = this.planOf(conversationId, ctx);
    return failSoft('set todos', async () => {
      logger.debug('[set_todos] Raw params: ' + JSON.stringify(params));

      const contents = normalizeSteps(params.todos);
      if (contents.length === 0) {
        return { success: false, message: 'No valid todos provided.' };
      }
      if (contents.length > MAX_TODOS) {
        return {
          success: false,
          message: `Too many todos (${contents.length}). Keep the list to at most ${MAX_TODOS} by merging related work.`,
        };
      }

      const tooLong = contents.findIndex((c) => c.length > MAX_TODO_CHARS);
      if (tooLong >= 0) {
        return {
          success: false,
          message: `Todo ${tooLong + 1} is too long (${contents[tooLong].length} characters). Keep each todo to at most ${MAX_TODO_CHARS} characters.`,
        };
      }

      // `undefined` means "keep the current goal", so the UI is not told it changed
      const override = params.goal?.trim() || null;
      if (override) await pinGoal(override);
      await this.replaceTodos(conversationId, contents);

      const todos = (await findTodos()).map(toTodoItem);
      const goal = override ?? undefined;
      ctx.emitter?.emit('todos-updated', todos, goal);
      return {
        success: true,
        message: `Set ${todos.length} todos${goal ? ' and pinned its goal' : ''}. Mark the one you work on with transition_todo(id, "in_progress"), and "completed" once its outcome is in.`,
        goal,
        todos,
      };
    });
  }

  @AgentFunction({
    name: 'append_todo',
    description:
      'Append a todo to the list. Params: content (string). Use it for work the goal needs that you discover on the way (e.g. a candidate to verify); the list holds at most ' +
      MAX_TODOS +
      '. Do not use it to re-create todos you forgot: set_todos replaces the whole list.',
    inputSchema: appendTodoInput,
    permissions: 'ungated',
    gate: 'none',
    available: mainAgentOnly,
  })
  async appendTodo(
    params: z.infer<typeof appendTodoInput>,
    ctx: AgentFunctionContext,
  ) {
    const { conversationId } = ctx;
    if (!conversationId) return noConversation();
    const { emitTodos } = this.planOf(conversationId, ctx);
    return failSoft('add todo', async () => {
      const content = params.content.trim();
      if (!content) {
        return { success: false, message: 'The todo is empty.' };
      }
      if (content.length > MAX_TODO_CHARS) {
        return {
          success: false,
          message: `The todo is too long (${content.length} characters). Keep it to at most ${MAX_TODO_CHARS} characters.`,
        };
      }

      // The cap and the next sortOrder are read under the conversation lock
      const added = await this.withListLock(conversationId, async (repo) => {
        const todos = await repo.find({
          where: { conversationId },
          order: TODO_ORDER,
        });
        if (todos.length >= MAX_TODOS) return null;
        const active = todos.filter(isActive).length;
        if (active > 0) {
          logger.debug(
            `[append_todo] Adding a todo while ${active} are still active`,
          );
        }
        return repo.save(
          repo.create({
            conversationId,
            content,
            status: 'pending',
            sortOrder: Math.max(-1, ...todos.map((t) => t.sortOrder)) + 1,
          }),
        );
      });
      if (!added) {
        return {
          success: false,
          message: `The list is full (${MAX_TODOS} todos). Complete the work it holds, or replace it with set_todos, merging related work.`,
        };
      }

      await emitTodos();
      return {
        success: true,
        message: `Added todo "${content}".`,
        todo: toTodoItem(added),
      };
    });
  }

  @AgentFunction({
    name: 'transition_todo',
    description:
      'Update the status of a todo. Call it at two points: (1) BEFORE working on a todo: transition_todo(id, "in_progress") — a subagent you dispatch serves the todo in progress; (2) AFTER its outcome is in (for delegated work: the results are back and you read them): transition_todo(id, "completed") or "failed". Move the current todo before the next one, in list order. Params: id (UUID of the todo), status (pending/in_progress/completed/failed).',
    inputSchema: transitionTodoInput,
    permissions: 'ungated',
    gate: 'none',
    available: mainAgentOnly,
  })
  transitionTodo(
    params: z.infer<typeof transitionTodoInput>,
    ctx: AgentFunctionContext,
  ) {
    const { conversationId } = ctx;
    if (!conversationId) return noConversation();
    const { emitTodos } = this.planOf(conversationId, ctx);
    return failSoft('update todo', async () => {
      // The read, the ordering guard and the write share the conversation
      // lock: a set_todos of the same step cannot delete the todo in between
      // and a parallel transition cannot pass the guard on a stale list
      const outcome = await this.withListLock(conversationId, async (repo) => {
        const todos = await repo.find({
          where: { conversationId },
          order: TODO_ORDER,
        });
        const target = todos.find((t) => t.id === params.id);
        if (!target) return { message: notFoundMessage(params.id) };

        // Server-side ordering guard: enforce sequential execution
        if (params.status === 'in_progress') {
          // Only the first pending/in_progress todo (by sortOrder) may be started
          const currentStep = todos.find(isActive);
          if (currentStep && currentStep.id !== target.id) {
            return {
              message: `REJECTED: Cannot start "${target.content}" (sortOrder ${target.sortOrder}). You must complete the current todo first: "${currentStep.content}" (sortOrder ${currentStep.sortOrder}). Work the list in order.`,
            };
          }
        } else if (
          (params.status === 'completed' || params.status === 'failed') &&
          // Can only complete/fail a todo that is currently in_progress
          target.status !== 'in_progress'
        ) {
          return {
            message: `REJECTED: Cannot mark "${target.content}" as ${params.status}. It is currently "${target.status}". Call transition_todo(id, "in_progress") before completing or failing a todo.`,
          };
        }

        // An UPDATE, never a save: save would insert the row again if it is gone
        const { affected } = await repo.update(
          { id: target.id, conversationId },
          { status: params.status },
        );
        if (!affected) return { message: notFoundMessage(params.id) };
        target.status = params.status;
        return { target };
      });
      if (!outcome.target) return { success: false, message: outcome.message };

      await emitTodos();
      return {
        success: true,
        message: `Updated "${outcome.target.content}" -> ${params.status}`,
        todo: toTodoItem(outcome.target),
      };
    });
  }
}
