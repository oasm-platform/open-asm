import { AuditActorType, AuditOutcome } from '@/common/enums/enum';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import { EVENT_CATALOG } from '@/modules/event-bridge/contracts/event-catalog';
import { EventBridgeService } from '@/modules/event-bridge/publishing/event-bridge.service';
import { RedisService } from '@/services/redis/redis.service';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { APPROVAL_TIMEOUT_MS } from '../agents.approvals';
import { publishStreamPart } from '../exploration/exploration-stream';

export type OperatorQuestionKind = 'otp' | 'captcha' | 'decision' | 'credential';

const KINDS: readonly OperatorQuestionKind[] = ['otp', 'captcha', 'decision', 'credential'];
const KEY_PREFIX = 'agents:operator';
/** Carries an answer to the instance whose worker waits for it; the only place an answer travels */
export const OPERATOR_SYNC_CHANNEL = `${KEY_PREFIX}:sync`;
/** A prompt waits as long as an approval does (decision D5) */
export const OPERATOR_QUESTION_TIMEOUT_MS = APPROVAL_TIMEOUT_MS;
/** Remembers that a question was answered, so two simultaneous answers settle it once */
const DECIDED_TTL_MS = OPERATOR_QUESTION_TIMEOUT_MS + 60_000;
const QUESTION_MAX_CHARS = 1_000;
const OPTIONS_MAX = 12;
const OPTION_MAX_CHARS = 200;
const ANSWER_MAX_CHARS = 2_000;

export interface OperatorQuestionInput {
  workspaceId: string;
  conversationId: string;
  /** The conversation owner: the only one who may answer */
  userId: string;
  question: string;
  kind: OperatorQuestionKind;
  options?: string[];
  /** The answer is a secret: it reaches the waiting worker and nothing else (decision D3) */
  sensitive: boolean;
  taskId?: string;
  agentName?: string;
  abortSignal?: AbortSignal;
}

export type OperatorAnswer =
  | { answered: true; answer: string }
  | { answered: false; reason: 'timeout' | 'aborted' };

/** What the console shows of a pending question; never an answer */
export interface OperatorQuestionView {
  id: string;
  conversationId: string;
  kind: OperatorQuestionKind;
  question: string;
  options?: string[];
  sensitive: boolean;
  taskId?: string;
  agentName?: string;
  createdAt: string;
  expiresAt: string;
}

/** What any instance needs to know to check who may answer and where the answer goes */
interface StoredQuestion extends OperatorQuestionView {
  userId: string;
  workspaceId: string;
}

interface PendingQuestion {
  meta: StoredQuestion;
  settle: (answer: OperatorAnswer) => void;
}

type SyncMessage = { from: string; type: 'answer'; id: string; answer: string };

const isString = (value: unknown): value is string => typeof value === 'string';

/** Anything that reaches the sync channel is checked before it settles a question */
function isSyncMessage(value: unknown): value is SyncMessage {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    isString(m.from) &&
    m.type === 'answer' &&
    isString(m.id) &&
    isString(m.answer) &&
    m.answer.length <= ANSWER_MAX_CHARS
  );
}

function isStoredQuestion(value: unknown): value is StoredQuestion {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    isString(m.id) &&
    isString(m.userId) &&
    isString(m.workspaceId) &&
    isString(m.conversationId) &&
    isString(m.question) &&
    isString(m.createdAt) &&
    isString(m.expiresAt) &&
    typeof m.sensitive === 'boolean' &&
    KINDS.includes(m.kind as OperatorQuestionKind)
  );
}

const viewOf = ({ userId: _userId, workspaceId: _workspaceId, ...view }: StoredQuestion): OperatorQuestionView =>
  view;

/**
 * Questions a worker (or the planner) puts to the conversation owner when no
 * tool can answer: a code, a captcha, a decision, a credential. Same shape as
 * the approval prompts: the instance running the worker waits on a promise,
 * the prompt record lives in Redis so any instance can check the owner and
 * take the answer, and the answer crosses to the waiting instance on a
 * channel. An answer is never written anywhere: not Redis keys, not logs, not
 * the graph.
 */
@Injectable()
export class OperatorQuestionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OperatorQuestionsService.name);
  /** Tells this instance's messages from the others' on the sync channel */
  private readonly instanceId = randomUUID();
  private readonly pending = new Map<string, PendingQuestion>();
  // `RedisService.subscribe` hangs the callback on the connection's 'message'
  // event, so it also hears every other channel: filter by channel
  private readonly onSync = (channel: string, raw: string) => {
    if (channel === OPERATOR_SYNC_CHANNEL) this.handleSync(raw);
  };

  constructor(
    private readonly redis: RedisService,
    private readonly eventBridge: EventBridgeService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.redis.subscribe(OPERATOR_SYNC_CHANNEL, this.onSync);
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.unsubscribe(OPERATOR_SYNC_CHANNEL, this.onSync).catch(() => undefined);
    // Nobody can answer any more: free the workers still waiting
    for (const entry of [...this.pending.values()]) entry.settle({ answered: false, reason: 'aborted' });
  }

  private static pendingKey = (id: string) => `${KEY_PREFIX}:pending:${id}`;
  private static decidedKey = (id: string) => `${KEY_PREFIX}:decided:${id}`;
  private static conversationKey = (conversationId: string) => `${KEY_PREFIX}:conv:${conversationId}`;

  /**
   * Blocks until the owner answers, the window of an approval passes, or the
   * run is stopped. The caller decides what a missing answer means.
   */
  async ask(input: OperatorQuestionInput): Promise<OperatorAnswer> {
    if (input.abortSignal?.aborted) return { answered: false, reason: 'aborted' };
    const id = randomUUID();
    const now = Date.now();
    // As the owner will send them back: trimmed, once each, and not without end
    const options = [...new Set((input.options ?? []).map((o) => o.trim()).filter(Boolean))]
      .slice(0, OPTIONS_MAX)
      .map((o) => o.slice(0, OPTION_MAX_CHARS));
    const meta: StoredQuestion = {
      id,
      userId: input.userId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      kind: input.kind,
      question: input.question.slice(0, QUESTION_MAX_CHARS),
      // A code, a captcha and a credential are secrets whatever the caller says
      sensitive: input.sensitive || input.kind !== 'decision',
      ...(options.length ? { options } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.agentName ? { agentName: input.agentName } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + OPERATOR_QUESTION_TIMEOUT_MS).toISOString(),
    };

    const outcome = new Promise<OperatorAnswer>((resolve) => {
      const settle = (answer: OperatorAnswer) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        input.abortSignal?.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      const onAbort = () => settle({ answered: false, reason: 'aborted' });
      const timer = setTimeout(
        () => settle({ answered: false, reason: 'timeout' }),
        OPERATOR_QUESTION_TIMEOUT_MS,
      );
      this.pending.set(id, { meta, settle });
      input.abortSignal?.addEventListener('abort', onAbort, { once: true });
    });

    // Before the owner sees the question, so an answer sent to another instance finds it
    await this.store(meta);
    await this.announce(meta);
    const answer = await outcome;
    await this.cleanup(meta, answer.answered ? 'answered' : answer.reason);
    return answer;
  }

  /**
   * The owner's answer, from any instance. The first answer wins; a second
   * one is a no-op. When the worker waits on another instance the answer is
   * sent there, and refused (so the owner retries) if it cannot be sent.
   */
  async answer(id: string, workspaceId: string, userId: string, answer: string): Promise<void> {
    const local = this.pending.get(id);
    const meta = local?.meta ?? (await this.readMeta(id));
    if (!meta || meta.userId !== userId || meta.workspaceId !== workspaceId) {
      throw new NotFoundError('Operator question not found');
    }
    // A secret is delivered as typed: its spaces may matter
    const text = (meta.sensitive && meta.kind !== 'decision' ? answer : answer.trim()).slice(0, ANSWER_MAX_CHARS);
    if (!text.trim()) throw new InvalidInputError('An answer is required');
    if (meta.kind === 'decision' && meta.options?.length && !meta.options.includes(text)) {
      throw new InvalidInputError('The answer must be one of the offered options');
    }
    if (!(await this.claim(id))) return;
    if (local) {
      local.settle({ answered: true, answer: text });
      return;
    }
    try {
      await this.redis.publish(
        OPERATOR_SYNC_CHANNEL,
        JSON.stringify({ from: this.instanceId, type: 'answer', id, answer: text } satisfies SyncMessage),
      );
    } catch {
      // Not logged with the message: it holds the answer
      await this.releaseClaim(id);
      throw new Error('Could not deliver the answer, try again');
    }
  }

  /** The owner's questions still waiting in a conversation, oldest first */
  async listPending(
    workspaceId: string,
    userId: string,
    conversationId: string,
  ): Promise<OperatorQuestionView[]> {
    let ids: string[];
    try {
      ids = await this.redis.cacheClient.smembers(OperatorQuestionsService.conversationKey(conversationId));
    } catch (error) {
      this.logger.warn(`Could not list the pending questions of ${conversationId}: ${String(error)}`);
      return [];
    }
    const found: StoredQuestion[] = [];
    for (const id of ids) {
      const meta = await this.readMeta(id);
      if (!meta) {
        // Expired or answered on another instance
        await this.redis.cacheClient
          .srem(OperatorQuestionsService.conversationKey(conversationId), id)
          .catch(() => undefined);
        continue;
      }
      if (meta.workspaceId === workspaceId && meta.userId === userId && meta.conversationId === conversationId) {
        found.push(meta);
      }
    }
    return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(viewOf);
  }

  private async store(meta: StoredQuestion): Promise<void> {
    try {
      const client = this.redis.cacheClient;
      await client.set(
        OperatorQuestionsService.pendingKey(meta.id),
        JSON.stringify(meta),
        'PX',
        OPERATOR_QUESTION_TIMEOUT_MS,
      );
      const index = OperatorQuestionsService.conversationKey(meta.conversationId);
      await client.sadd(index, meta.id);
      await client.pexpire(index, OPERATOR_QUESTION_TIMEOUT_MS + 60_000);
    } catch (error) {
      // It can still be answered on this instance
      this.logger.warn(`Could not store the operator question: ${String(error)}`);
    }
  }

  /** The console learns of the question through the open chat stream, or an event for the owner */
  private async announce(meta: StoredQuestion): Promise<void> {
    await publishStreamPart(this.redis, meta.conversationId, {
      type: 'data-operator-question',
      data: { ...viewOf(meta) },
    });
    await this.eventBridge.publishSafely(EVENT_CATALOG.agent.operator.question, {
      workspaceId: meta.workspaceId,
      outcome: AuditOutcome.Success,
      actor: { type: AuditActorType.Agent, id: meta.userId },
      resourceType: 'conversation',
      resourceId: meta.conversationId,
      metadata: { kind: meta.kind },
    });
  }

  private async cleanup(meta: StoredQuestion, outcome: 'answered' | 'timeout' | 'aborted'): Promise<void> {
    try {
      await this.redis.cacheClient.del(OperatorQuestionsService.pendingKey(meta.id));
      await this.redis.cacheClient.srem(OperatorQuestionsService.conversationKey(meta.conversationId), meta.id);
    } catch (error) {
      // The record expires on its own
      this.logger.warn(`Could not clear the operator question: ${String(error)}`);
    }
    await publishStreamPart(this.redis, meta.conversationId, {
      type: 'data-operator-question-resolved',
      data: { id: meta.id, outcome },
    });
  }

  private async readMeta(id: string): Promise<StoredQuestion | undefined> {
    try {
      const raw = await this.redis.cacheClient.get(OperatorQuestionsService.pendingKey(id));
      if (!raw) return undefined;
      const meta: unknown = JSON.parse(raw);
      return isStoredQuestion(meta) ? meta : undefined;
    } catch (error) {
      this.logger.warn(`Could not read the operator question: ${String(error)}`);
      return undefined;
    }
  }

  /** True for the one answer that settles the question; when Redis cannot say, this instance goes ahead */
  private async claim(id: string): Promise<boolean> {
    try {
      const claimed = await this.redis.cacheClient.set(
        OperatorQuestionsService.decidedKey(id),
        '1',
        'PX',
        DECIDED_TTL_MS,
        'NX',
      );
      return claimed === 'OK';
    } catch (error) {
      this.logger.warn(`Could not claim the operator question: ${String(error)}`);
      return true;
    }
  }

  private async releaseClaim(id: string): Promise<void> {
    try {
      await this.redis.cacheClient.del(OperatorQuestionsService.decidedKey(id));
    } catch (error) {
      this.logger.warn(`Could not release the operator question: ${String(error)}`);
    }
  }

  private handleSync(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isSyncMessage(parsed) || parsed.from === this.instanceId) return;
    this.pending.get(parsed.id)?.settle({ answered: true, answer: parsed.answer });
  }
}
