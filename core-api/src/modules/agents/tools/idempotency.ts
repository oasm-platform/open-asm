import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';

import type { RedisService } from '@/services/redis/redis.service';

const logger = new Logger('ToolIdempotency');

/** How long a tool call's record (running marker or stored result) lives */
export const TOOL_IDEMPOTENCY_TTL_S = 60 * 60;

export const toolIdempotencyKey = (
  conversationId: string,
  toolCallId: string,
  fingerprint?: string,
  scope?: string,
): string =>
  `agents:idem:${conversationId}:${scope ? `${scope}:` : ''}${toolCallId}${
    fingerprint ? `:${createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}` : ''
  }`;

interface Options<T> {
  conversationId?: string;
  toolCallId?: string;
  /**
   * The call's input. Some providers reuse ids like `call_0` across turns, so
   * the key also covers the input: only the same id with the same input is a
   * retry.
   */
  fingerprint?: string;
  /**
   * Who runs the call (a subagent id): workers of one conversation share it,
   * and may send the same call id with the same input.
   */
  scope?: string;
  /**
   * Called when the call throws: true when its effect may already have
   * happened, so the claim stays and a retry is refused instead of repeating
   * it. Default: the claim is freed.
   */
  keepOnError?: () => boolean;
  /**
   * What to do when Redis cannot be read: true runs the call without the
   * duplicate check, false (default) refuses it. Fail closed for a call whose
   * repeat does harm (a shell command).
   */
  failOpen?: boolean;
  /** Whether a finished call's result is kept for retries; false frees the record (default: always keep) */
  store?: (result: T) => boolean;
}

export type OnceOutcome<T> =
  | { kind: 'ran'; result: T }
  /** A retry of a call that already finished: its stored result */
  | { kind: 'replayed'; result: T }
  | {
      kind: 'refused';
      /** in_flight: running now, or interrupted before it stored a result. unavailable: Redis could not tell. */
      reason: 'in_flight' | 'unavailable';
      message: string;
    };

/**
 * Runs a side-effecting tool call at most once per (conversation, tool call
 * id), so a retry of the same call (a redelivered request, a resumed run)
 * returns the stored result instead of acting twice.
 *
 * `SET NX` on `agents:idem:<conversationId>:<toolCallId>` claims the call; the
 * result replaces the claim for `TOOL_IDEMPOTENCY_TTL_S`. A call that throws,
 * or whose result `store` rejects, frees the claim so a retry may run. A
 * claim left by a crash blocks retries of that id until it expires: not
 * running a call that may have half-run is the point. Without a conversation
 * or call id there is nothing to key by and the call just runs.
 */
export async function runOncePerToolCall<T>(
  redis: Pick<RedisService, 'cacheClient'>,
  options: Options<T>,
  run: () => Promise<T>,
): Promise<OnceOutcome<T>> {
  const {
    conversationId,
    toolCallId,
    fingerprint,
    scope,
    failOpen = false,
    store,
    keepOnError,
  } = options;
  if (!conversationId || !toolCallId) {
    return { kind: 'ran', result: await run() };
  }
  const key = toolIdempotencyKey(conversationId, toolCallId, fingerprint, scope);
  const client = redis.cacheClient;

  let claimed: string | null;
  try {
    claimed = await client.set(
      key,
      JSON.stringify({ state: 'running' }),
      'EX',
      TOOL_IDEMPOTENCY_TTL_S,
      'NX',
    );
  } catch (error) {
    if (failOpen) {
      logger.warn(
        `Duplicate check of tool call ${toolCallId} skipped, Redis unavailable: ${String(error)}`,
      );
      return { kind: 'ran', result: await run() };
    }
    return {
      kind: 'refused',
      reason: 'unavailable',
      message:
        'Not executed: could not check whether this call already ran (Redis unavailable). Try again.',
    };
  }

  if (claimed !== 'OK') {
    let existing: { state?: string; result?: T } | null = null;
    try {
      const raw = await client.get(key);
      existing = raw ? (JSON.parse(raw) as { state?: string; result?: T }) : null;
    } catch {
      existing = null;
    }
    if (existing?.state === 'done') {
      return { kind: 'replayed', result: existing.result as T };
    }
    return {
      kind: 'refused',
      reason: 'in_flight',
      message:
        'Not executed again: this call is already running, or was interrupted before it finished. Check its effects before retrying.',
    };
  }

  let result: T;
  try {
    result = await run();
  } catch (error) {
    if (!keepOnError?.()) await free(client, key);
    throw error;
  }
  if (store && !store(result)) {
    await free(client, key);
    return { kind: 'ran', result };
  }
  try {
    await client.set(
      key,
      JSON.stringify({ state: 'done', result }),
      'EX',
      TOOL_IDEMPOTENCY_TTL_S,
    );
  } catch (error) {
    // The call ran; its claim stays, so a retry is refused rather than repeated
    logger.warn(
      `Result of tool call ${toolCallId} not stored: ${String(error)}`,
    );
  }
  return { kind: 'ran', result };
}

async function free(
  client: Pick<RedisService['cacheClient'], 'del'>,
  key: string,
): Promise<void> {
  try {
    await client.del(key);
  } catch (error) {
    logger.warn(`Could not free ${key}: ${String(error)}`);
  }
}
