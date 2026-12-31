import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { RedisService } from '@/services/redis/redis.service';
import {
  type BrowserCallPush,
  type ConversationWorkerPick,
  type RemoteCommandOptions,
  type RemoteExecuteCommand,
  REMOTE_EXECUTE_ACCEPTED,
  REMOTE_EXECUTE_EVENT_BROWSER_CALL,
  RemoteExecuteSubscribeService,
  type ToolRunPayload,
} from '@/modules/workers/remote-execute-subscribe.service';

export interface RemoteCommandResult {
  id: string;
  workerId: string;
  sessionId: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
  timedOut: boolean;
  /** stdout went past maxOutputChars: only its start is kept. */
  stdoutTruncated: boolean;
  /** Base64 image the worker sent with the result: a browser call's live view. */
  image?: string;
  /** The caller settled the forwarded call as abandoned before the holder accepted it: it never reached a worker. */
  notDelivered?: boolean;
}

/** Default cap on the stdout/stderr kept in memory per call. */
export const REMOTE_OUTPUT_MAX_CHARS = 10 * 1024 * 1024;

/** Core's wait for one browser call; the worker's own budget is 55 s. */
export const BROWSER_CALL_TIMEOUT_MS = 60_000;
/** The worker caps a browser response body at 16 MiB. */
const BROWSER_RESPONSE_MAX_CHARS = 16 * 1024 * 1024;

export const BROWSER_UNSUPPORTED_MESSAGE =
  'this worker does not support the browser; upgrade the worker';
export const BROWSER_NOT_DELIVERED_MESSAGE =
  "the browser's worker did not answer; retry the action";
/** How long a forwarded browser call waits for the holder's receipt. */
const BROWSER_RECEIPT_TIMEOUT_MS = 2_000;
export const BROWSER_CALL_TIMEOUT_MESSAGE =
  'the browser call timed out; the page state is unknown — take a snapshot before retrying';

/** A browser call failed; the message is meant for the model. */
export class BrowserCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserCallError';
  }
}

export interface BrowserCallOptions {
  workspaceId: string;
  conversationId: string;
  sessionKey: string;
  /** One JSON-RPC message for the session's MCP endpoint. */
  body: object;
  /** Ask the worker for a screenshot of the page after the call. */
  liveView: boolean;
  /** The Obscura image the worker starts the session from. */
  image: string;
  abortSignal?: AbortSignal;
}

export interface BrowserCallResult {
  /** The parsed JSON-RPC response. */
  response: unknown;
  /** Base64 live-view screenshot, when the worker sent one. */
  image?: string;
}

/**
 * Where a browser session lives: a known worker, or a conversation's. The
 * workspace goes to the worker, which closes only a session that workspace
 * opened.
 */
export type BrowserCloseTarget =
  | { workerId: string; workspaceId: string }
  | { conversationId: string; workspaceId: string };

export interface ToolRunWaitOptions {
  abortSignal?: AbortSignal;
  /** Runs once the worker has the tool run (e.g. pin the conversation). */
  onPushed?: () => Promise<void>;
  maxOutputChars?: number;
}

interface CollectOptions {
  onEvent?: ResultEventListener;
  abortSignal?: AbortSignal;
  maxOutputChars?: number;
  onPushed?: () => Promise<void>;
  /** Core stopped waiting (timeout/abort) before the worker finished. */
  onGiveUp?: (pushed: RemoteExecuteCommand) => void;
  /**
   * After `timeoutMs` without a REMOTE_EXECUTE_ACCEPTED receipt (or any
   * result), `abandon` settles the call; only when it wins does the wait end
   * with `notDelivered`. Otherwise (the holder accepted it, or unknown) the
   * wait goes on to the normal timeout.
   */
  receipt?: { timeoutMs: number; abandon: () => Promise<boolean> };
}

enum ResultEventType {
  STDOUT = 1,
  STDERR = 2,
  EXIT = 3,
  ERROR = 4,
  /** data: base64 live-view screenshot, sent before a browser call's EXIT. */
  IMAGE = 5,
}

type ResultEventListener = (event: {
  type: ResultEventType;
  data: string;
  exitCode: number;
}) => void;

interface ResultEvent {
  id: string;
  sessionId: string;
  type: ResultEventType;
  data: string;
  exitCode: number;
}

@Injectable()
export class RemoteExecuteService {
  private readonly logger = new Logger(RemoteExecuteService.name);

  constructor(
    private readonly redisService: RedisService,
    private readonly remoteExecuteSubscribeService: RemoteExecuteSubscribeService,
  ) {}

  private static normalizeEventType(
    raw: string | number,
  ): ResultEventType | null {
    if (typeof raw === 'number') {
      if (raw >= 1 && raw <= 5) return raw;
      return null;
    }

    const map: Record<string, ResultEventType> = {
      REMOTE_EXECUTE_RESULT_STDOUT: ResultEventType.STDOUT,
      REMOTE_EXECUTE_RESULT_STDERR: ResultEventType.STDERR,
      REMOTE_EXECUTE_RESULT_EXIT: ResultEventType.EXIT,
      REMOTE_EXECUTE_RESULT_ERROR: ResultEventType.ERROR,
      REMOTE_EXECUTE_RESULT_IMAGE: ResultEventType.IMAGE,
      '1': ResultEventType.STDOUT,
      '2': ResultEventType.STDERR,
      '3': ResultEventType.EXIT,
      '4': ResultEventType.ERROR,
      '5': ResultEventType.IMAGE,
    };

    return map[raw] ?? null;
  }

  /**
   * Subscribe to Redis channel FIRST, then push the command.
   * This prevents the race condition where fast commands finish
   * before we can subscribe to their results.
   *
   * Collects all events (stdout, stderr) until EXIT or ERROR is received.
   * When core stops waiting (timeout or abort) the worker is told to kill the
   * command.
   */
  waitForResult(
    command: string,
    sessionId: string,
    conversationId: string,
    workspaceId: string,
    timeoutMs = 60_000,
    onEvent?: ResultEventListener,
    abortSignal?: AbortSignal,
    /** Runs with the picked worker id before the command is pushed to it. */
    beforePush?: (workerId: string) => Promise<boolean>,
    opts?: RemoteCommandOptions,
  ): Promise<RemoteCommandResult> {
    return this.collectResults(
      sessionId,
      command,
      () =>
        this.remoteExecuteSubscribeService.pushCommandWithConversation(
          conversationId,
          workspaceId,
          sessionId,
          command,
          beforePush,
          opts,
        ),
      timeoutMs,
      { onEvent, abortSignal, onGiveUp: this.cancelOnWorker(sessionId) },
    );
  }

  /**
   * Runs one connector tool on the given worker and returns its raw output.
   * Not a job: nothing is written to the database. `command` in the result
   * is `<tool> <target>` for display. When core stops waiting (timeout or
   * abort) the worker is told to kill the run.
   */
  waitForToolRun(
    workerId: string,
    toolRun: ToolRunPayload,
    sessionId: string,
    timeoutMs: number,
    options: ToolRunWaitOptions = {},
  ): Promise<RemoteCommandResult> {
    return this.collectResults(
      sessionId,
      `${toolRun.tool} ${toolRun.target}`,
      () =>
        Promise.resolve(
          this.remoteExecuteSubscribeService.pushToolRun(
            workerId,
            sessionId,
            toolRun,
          ),
        ),
      timeoutMs,
      {
        ...options,
        onGiveUp: this.cancelOnWorker(sessionId),
      },
    );
  }

  /** Workers that only know cancels of tool runs ignore one for a command. */
  private cancelOnWorker(sessionId: string) {
    return (pushed: RemoteExecuteCommand) =>
      this.remoteExecuteSubscribeService.pushCancelToolRun(
        pushed.workerId,
        sessionId,
      );
  }

  /**
   * Sends one JSON-RPC message to the browser session `sessionKey` on the
   * conversation's worker and returns the parsed response. Throws
   * `ServiceUnavailableException` when no worker can take it, and
   * `BrowserCallError` (model-readable) for a worker without the browser, a
   * worker-side ERROR, a timeout, an abort or a reply that is not JSON.
   */
  async callBrowser(opts: BrowserCallOptions): Promise<BrowserCallResult> {
    let pick = await this.pickBrowserWorker(opts);
    // A new pin is claimed before the push, first writer wins: parallel first
    // calls (a subagent's, on another instance) must not end up on different
    // workers, each with its own browser. The loser takes the winner's pin,
    // forwarded if another instance holds it; it claims only once.
    if (
      pick.pin &&
      !(await this.remoteExecuteSubscribeService.claimConversationPin(
        opts.conversationId,
        pick.workerId,
        pick.replaces,
      ))
    ) {
      pick = { ...(await this.pickBrowserWorker(opts)), pin: false };
    }
    const { workerId } = pick;

    const id = randomUUID();
    const call: BrowserCallPush = {
      workerId,
      id,
      sessionKey: opts.sessionKey,
      image: opts.image,
      body: Buffer.from(JSON.stringify(opts.body), 'utf8'),
      liveView: opts.liveView,
      workspaceId: opts.workspaceId,
    };
    const result = await this.collectResults(
      id,
      'browser',
      async () => {
        const sent = pick.remote
          ? await this.remoteExecuteSubscribeService.forwardBrowserCall(call)
          : this.remoteExecuteSubscribeService.pushBrowserCall(call);
        return sent
          ? {
              id,
              workerId,
              type: REMOTE_EXECUTE_EVENT_BROWSER_CALL,
              sessionId: id,
              command: '',
            }
          : null;
      },
      BROWSER_CALL_TIMEOUT_MS,
      {
        abortSignal: opts.abortSignal,
        maxOutputChars: BROWSER_RESPONSE_MAX_CHARS,
        // Only the holder instance can tell whether a forwarded call went out
        receipt: pick.remote
          ? {
              timeoutMs: BROWSER_RECEIPT_TIMEOUT_MS,
              abandon: () =>
                this.remoteExecuteSubscribeService.abandonForwardedBrowserCall(
                  id,
                ),
            }
          : undefined,
      },
    );

    if (result.notDelivered) {
      throw new BrowserCallError(BROWSER_NOT_DELIVERED_MESSAGE);
    }
    if (result.error !== null) {
      throw new BrowserCallError(
        result.error || 'the browser call failed on the worker',
      );
    }
    if (result.timedOut) {
      throw new BrowserCallError(BROWSER_CALL_TIMEOUT_MESSAGE);
    }
    if (result.stdoutTruncated) {
      throw new BrowserCallError(
        'the browser response was too large (over 16 MiB); ask for less, e.g. a smaller snapshot',
      );
    }
    let response: unknown;
    try {
      response = JSON.parse(result.stdout);
    } catch {
      throw new BrowserCallError(
        'the worker sent a browser response that is not JSON',
      );
    }
    return { response, ...(result.image ? { image: result.image } : {}) };
  }

  /** A worker with the browser for the conversation (pin first). */
  private async pickBrowserWorker(
    opts: BrowserCallOptions,
  ): Promise<ConversationWorkerPick> {
    // An unpinned conversation must not land on an older worker while one with
    // the browser is online; a pin another instance holds gets the call
    // forwarded, since its session (page, tabs, refs) lives only there.
    const pick = await this.remoteExecuteSubscribeService.pickConversationWorker(
      opts.conversationId,
      opts.workspaceId,
      (id) => this.remoteExecuteSubscribeService.workerSupportsBrowser(id),
      { allowRemote: true },
    );
    if (!pick) {
      throw new ServiceUnavailableException(
        'No available worker for remote execution',
      );
    }
    // Checked before any pin is claimed for it
    if (
      !(await this.remoteExecuteSubscribeService.workerSupportsBrowser(
        pick.workerId,
      ))
    ) {
      throw new BrowserCallError(BROWSER_UNSUPPORTED_MESSAGE);
    }
    // A local stream the worker has left for another instance is ended here
    // and the call goes to that instance, not into the dead stream
    if (
      !pick.remote &&
      (await this.remoteExecuteSubscribeService.yieldIfHeldElsewhere(
        pick.workerId,
      ))
    ) {
      return { ...pick, remote: true };
    }
    return pick;
  }

  /**
   * Tells the worker holding the session to stop it, on whichever instance
   * holds its stream. For a conversation only its pin is used, never a
   * fallback worker, which could not hold the session. Best effort: false when
   * nothing was sent (no pin, a pin without the browser, or the Redis fan-out
   * failed). Never pins a conversation.
   */
  async closeBrowser(
    target: BrowserCloseTarget,
    sessionKey: string,
  ): Promise<boolean> {
    let workerId: string;
    if ('workerId' in target) {
      workerId = target.workerId;
    } else {
      const pinned =
        await this.remoteExecuteSubscribeService.findConversationPin(
          target.conversationId,
          target.workspaceId,
        );
      if (!pinned) return false;
      workerId = pinned;
      if (
        !(await this.remoteExecuteSubscribeService.workerSupportsBrowser(
          workerId,
        ))
      ) {
        return false;
      }
    }
    try {
      await this.remoteExecuteSubscribeService.pushBrowserClose(
        workerId,
        sessionKey,
        target.workspaceId,
      );
      return true;
    } catch (err) {
      this.logger.warn(
        `Failed to close browser session on worker ${workerId}: ${String(err)}`,
      );
      return false;
    }
  }

  private async collectResults(
    sessionId: string,
    command: string,
    push: () => Promise<RemoteExecuteCommand | null>,
    timeoutMs: number,
    {
      onEvent,
      abortSignal,
      maxOutputChars = REMOTE_OUTPUT_MAX_CHARS,
      onPushed,
      onGiveUp,
      receipt,
    }: CollectOptions = {},
  ): Promise<RemoteCommandResult> {
    const channel = `remote-execute:results:${sessionId}`;

    // Output is accumulated as it arrives, capped: a chatty tool must not
    // hold hundreds of MB per call in the heap.
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let eventCount = 0;
    let exitEvent: ResultEvent | undefined;
    let errorEvent: ResultEvent | undefined;
    let image: string | undefined;
    const append = (kept: string, data: string): string => {
      const room = maxOutputChars - kept.length;
      if (room <= 0) return kept;
      return data.length > room ? kept + data.slice(0, room) : kept + data;
    };
    let resolved = false;
    let received = false;
    let waitResolve: (() => void) | null = null;

    this.logger.debug(`[waitForResult] Subscribing to channel: ${channel}`);

    await this.redisService.subscribe(channel, (ch, raw) => {
      if (ch !== channel) return;
      if (resolved) return;

      this.logger.debug(
        `[waitForResult] Received message on ${ch}: ${raw.substring(0, 100)}`,
      );

      try {
        const parsed = JSON.parse(raw) as {
          id: string;
          sessionId: string;
          type: string | number;
          data: string;
          exitCode: number;
        };

        received = true;
        if (parsed.type === REMOTE_EXECUTE_ACCEPTED) return;

        const normalizedType = RemoteExecuteService.normalizeEventType(
          parsed.type,
        );
        if (normalizedType === null) {
          this.logger.warn(
            `[waitForResult] Unknown event type "${String(parsed.type)}" — skipping`,
          );
          return;
        }

        const event: ResultEvent = {
          id: parsed.id,
          sessionId: parsed.sessionId,
          type: normalizedType,
          data: parsed.data,
          exitCode: parsed.exitCode,
        };
        eventCount++;
        const data = event.data ?? '';
        if (event.type === ResultEventType.IMAGE) {
          // Kept for the result only: live listeners stream text.
          if (data) image = data;
          return;
        }
        if (event.type === ResultEventType.STDOUT) {
          if (stdout.length + data.length > maxOutputChars) {
            stdoutTruncated = true;
          }
          stdout = append(stdout, data);
        } else if (event.type === ResultEventType.STDERR) {
          stderr = append(stderr, data);
        } else if (event.type === ResultEventType.EXIT) {
          exitEvent ??= event;
        } else {
          errorEvent ??= event;
        }

        try {
          onEvent?.({
            type: event.type,
            data: event.data,
            exitCode: event.exitCode,
          });
        } catch (err) {
          this.logger.warn(
            `onEvent callback threw: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        this.logger.debug(
          `[waitForResult] Event type: ${event.type}, exitCode: ${event.exitCode}`,
        );

        if (
          event.type === ResultEventType.EXIT ||
          event.type === ResultEventType.ERROR
        ) {
          resolved = true;
          this.logger.debug(
            `[waitForResult] Command finished, type=${event.type}`,
          );

          this.remoteExecuteSubscribeService.removeSession(sessionId);

          this.redisService.unsubscribe(channel).catch((err) => {
            this.logger.warn(`Failed to unsubscribe from ${channel}: ${err}`);
          });

          if (waitResolve) {
            waitResolve();
          }
        }
      } catch (err) {
        this.logger.warn(`Failed to parse Redis message: ${String(err)}`);
      }
    });

    // Cancelled while subscribing: never start the work.
    if (abortSignal?.aborted) {
      resolved = true;
      this.redisService.unsubscribe(channel).catch((err) => {
        this.logger.warn(`Failed to unsubscribe on abort: ${err}`);
      });
      return {
        id: '',
        workerId: '',
        sessionId,
        command,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: 'Cancelled by user',
        timedOut: false,
        stdoutTruncated: false,
      };
    }

    this.logger.debug(
      `[waitForResult] Subscription confirmed, pushing command`,
    );

    const pushResult = await push();

    if (!pushResult) {
      this.redisService.unsubscribe(channel).catch((err) => {
        this.logger.warn(`Failed to unsubscribe after push failure: ${err}`);
      });
      throw new ServiceUnavailableException(
        'No available worker for remote execution',
      );
    }

    if (onPushed) {
      try {
        await onPushed();
      } catch (err) {
        this.logger.warn(
          `onPushed callback threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.logger.debug(
      `[waitForResult] Command pushed, waiting for result (timeout: ${timeoutMs}ms)`,
    );

    let timer: NodeJS.Timeout | undefined;
    let receiptTimer: NodeJS.Timeout | undefined;
    let notDelivered = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      waitResolve?.();
    };
    await new Promise<void>((resolve) => {
      waitResolve = resolve;
      if (resolved) {
        // EXIT/ERROR already arrived while onPushed ran.
        resolve();
        return;
      }
      if (abortSignal?.aborted) onAbort();
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      if (receipt) {
        receiptTimer = setTimeout(() => {
          if (resolved || received) return;
          void receipt
            .abandon()
            .catch(() => false)
            .then((won) => {
              if (!won || resolved) return;
              resolved = true;
              notDelivered = true;
              this.logger.warn(
                `[waitForResult] No receipt for ${sessionId} after ${receipt.timeoutMs}ms`,
              );
              this.remoteExecuteSubscribeService.removeSession(sessionId);
              this.redisService.unsubscribe(channel).catch((err) => {
                this.logger.warn(
                  `Failed to unsubscribe without receipt: ${err}`,
                );
              });
              resolve();
            });
        }, receipt.timeoutMs);
      }
      timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.logger.warn(
            `[waitForResult] Timeout after ${timeoutMs}ms, collected ${eventCount} events`,
          );
          this.remoteExecuteSubscribeService.removeSession(sessionId);
          this.redisService.unsubscribe(channel).catch((err) => {
            this.logger.warn(`Failed to unsubscribe on timeout: ${err}`);
          });
          onGiveUp?.(pushResult);
        }
        resolve();
      }, timeoutMs);
    });
    clearTimeout(timer);
    clearTimeout(receiptTimer);
    abortSignal?.removeEventListener('abort', onAbort);
    if (aborted && !resolved) {
      resolved = true;
      this.remoteExecuteSubscribeService.removeSession(sessionId);
      this.redisService.unsubscribe(channel).catch((err) => {
        this.logger.warn(`Failed to unsubscribe on abort: ${err}`);
      });
      onGiveUp?.(pushResult);
    }

    const isTimedOut = !exitEvent && !errorEvent;

    this.logger.debug(
      `[waitForResult] Done. timedOut=${isTimedOut}, events=${eventCount}, exitCode=${exitEvent?.exitCode}`,
    );

    return {
      id: pushResult.id,
      workerId: pushResult.workerId,
      sessionId,
      command,
      stdout,
      stderr,
      exitCode: exitEvent?.exitCode ?? null,
      error: errorEvent?.data ?? (aborted ? 'Cancelled by user' : null),
      timedOut: isTimedOut && !aborted && !notDelivered,
      stdoutTruncated,
      ...(image ? { image } : {}),
      ...(notDelivered ? { notDelivered } : {}),
    };
  }
}
