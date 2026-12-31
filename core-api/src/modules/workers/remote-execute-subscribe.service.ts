import { WorkerScope, WorkerType } from '@/common/enums/enum';
import { AgentConversation } from '@/modules/agents/entities/agent-conversation.entity';
import { ConnectorRegistryService } from '@/modules/connectors/connector-registry.service';
import {
  compareStampedMark,
  RedisService,
} from '@/services/redis/redis.service';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { nanoid } from 'nanoid';
import { finalize, ReplaySubject } from 'rxjs';
import { IsNull, Repository } from 'typeorm';
import { WorkerInstance } from './entities/worker.entity';
import { WorkersService } from './workers.service';

export interface RemoteExecuteCommand {
  id: string;
  workerId: string;
  type: number;
  sessionId: string;
  command: string;
  /** RUN_TOOL only. */
  toolRun?: ToolRunPayload;
  /** COMMAND only: ask the worker to decrypt the command's HTTPS traffic. */
  interceptTls?: boolean;
  /** BROWSER_CALL only: the Obscura image the session container runs. */
  browserImage?: string;
  /** BROWSER_CALL / BROWSER_CLOSE: the session key, `b-<64 hex>`. */
  browserSession?: string;
  /** BROWSER_CALL only: one JSON-RPC message for the session's MCP endpoint. */
  browserRequest?: Buffer;
  /** BROWSER_CALL only: send a screenshot of the page as an IMAGE result. */
  browserLiveView?: boolean;
  /** BROWSER_CALL / BROWSER_CLOSE: the agent's workspace (per-workspace cap, session binding). */
  browserWorkspaceId?: string;
  /** BROWSER_CALL only: the workspace's own worker (no per-workspace cap). */
  browserWorkspaceWorker?: boolean;
}

/** Per-command options of an agent COMMAND push. */
export interface RemoteCommandOptions {
  interceptTls?: boolean;
}

export const REMOTE_EXECUTE_EVENT_BROWSER_CALL = 6;
const REMOTE_EXECUTE_EVENT_BROWSER_CLOSE = 7;

/**
 * Redis channel carrying BROWSER_CLOSE for a worker whose stream another
 * instance holds; only the holder pushes it.
 */
export const REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL =
  'remote-execute:browser-close';

interface BrowserCloseEvent {
  workerId: string;
  sessionKey: string;
  /** The worker closes only a session this workspace opened. */
  workspaceId: string;
}

/**
 * Redis channel carrying a BROWSER_CALL for a worker whose stream another
 * instance holds; only the holder pushes it. The worker's results come back
 * on `remote-execute:results:<id>` like any call's.
 */
export const REMOTE_EXECUTE_BROWSER_CALL_CHANNEL = 'remote-execute:browser-call';
/**
 * Type of the receipt the holder publishes on `remote-execute:results:<id>`
 * once it pushed a forwarded browser call: not output, and no proto event.
 */
export const REMOTE_EXECUTE_ACCEPTED = 'accepted';
/**
 * Settles a forwarded call once: the holder sets it to `accepted` before it
 * pushes, the caller to `abandoned` when the receipt is late. Whoever sets it
 * first decides whether the call ran.
 */
const forwardedCallKey = (id: string) => `remote-execute:browser-call:${id}`;
const FORWARDED_CALL_CLAIM_TTL_S = 120;

/**
 * `remote-execute:holder:<workerId>` names the instance holding that worker's
 * RemoteExecuteSubscribe stream (a per-process token), refreshed while the
 * stream is open. Only browser calls read it: their session lives on the
 * pinned worker, so they are forwarded to its holder instead of opening a
 * blank browser on a local fallback.
 */
export const REMOTE_EXECUTE_HOLDER_TTL_S = 30;
export const REMOTE_EXECUTE_HOLDER_REFRESH_MS = 10_000;
const holderKey = (workerId: string) => `remote-execute:holder:${workerId}`;

/** A forwarded call's result check on the holder outlives core's 60 s wait. */
const FORWARDED_CALL_RESULT_TTL_MS = 70_000;

/** One agent browser call for a worker (proto BROWSER_CALL). */
export interface BrowserCallPush {
  workerId: string;
  /** Per-call id, also the event's session id and result channel. */
  id: string;
  sessionKey: string;
  image: string;
  /** One JSON-RPC message for the session's MCP endpoint. */
  body: Buffer;
  liveView: boolean;
  workspaceId: string;
}

/**
 * A BrowserCallPush on the wire (body as base64). No image: the holder
 * starts its own manifest's agent browser image, never one from Redis.
 */
type ForwardedBrowserCall = Omit<BrowserCallPush, 'body' | 'image'> & {
  body: string;
};

/** One connector tool run for an agent (proto ToolRun). Not a job. */
export interface ToolRunPayload {
  tool: string;
  image: string;
  target: string;
  configJson: string;
  cpu?: string;
  memory?: string;
  timeoutSeconds?: number;
  /** Manifest egress "direct": skip the worker egress proxy. */
  directEgress?: boolean;
}

/** The worker picked for a conversation's next push. */
export interface ConversationWorkerPick {
  workerId: string;
  /** Persist it as the conversation's pin once the push succeeded. */
  pin: boolean;
  /** With `pin`: the out-of-scope pin it replaces (see claimConversationPin). */
  replaces?: string;
  /**
   * The pin's stream is held by another core instance: forward the call
   * there (only with `allowRemote`).
   */
  remote?: true;
}

export interface PickConversationWorkerOptions {
  /** Return a pin held by another instance as `remote` instead of a local fallback. */
  allowRemote?: boolean;
}

export interface RegisterWorkerOptions {
  /**
   * The worker runs agent shell commands in a per-session sandbox container
   * (it subscribed with AGENT_SANDBOX_HEADER).
   */
  sandboxed?: boolean;
  /**
   * The worker understands PING events (it subscribed with
   * REMOTE_EXECUTE_KEEPALIVE_HEADER): send one periodically.
   */
  keepalive?: boolean;
}

/**
 * The stream is otherwise silent between agent commands; proxies cut idle
 * streams (Cloudflare after ~100s, nginx after grpc_read_timeout).
 */
export const REMOTE_EXECUTE_PING_INTERVAL_MS = 30_000;
const REMOTE_EXECUTE_EVENT_PING = 5; // REMOTE_EXECUTE_SUBSCRIBE_EVENT_PING

/** What the subscribe service knows about a connected worker. */
interface ConnectedWorker {
  workspaceId: string | null;
  scope: WorkerScope;
  type: WorkerType;
  sandboxed: boolean;
}

/**
 * Global = cloud scope AND built-in, as createCloudWorker makes them. PROVIDER
 * workers (tool API keys) are cloud-scoped too but never global.
 */
export function isGlobalWorker(worker: {
  scope: WorkerScope;
  type: WorkerType;
}): boolean {
  return (
    worker.scope === WorkerScope.CLOUD && worker.type === WorkerType.BUILT_IN
  );
}

/**
 * A workspace worker serves its own workspace's agents; a global worker
 * serves every workspace, but only when it sandboxes agent commands — a
 * shared host must never run one tenant's shell next to another's.
 */
function servesAgents(worker: ConnectedWorker): boolean {
  if (worker.type === WorkerType.PROVIDER) return false;
  if (worker.scope === WorkerScope.WORKSPACE) return true;
  return isGlobalWorker(worker) && worker.sandboxed;
}

export interface WorkerRegistration {
  subject: ReplaySubject<RemoteExecuteCommand>;
  observable: ReturnType<ReplaySubject<RemoteExecuteCommand>['asObservable']>;
}

@Injectable()
export class RemoteExecuteSubscribeService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RemoteExecuteSubscribeService.name);

  private readonly workers = new Map<
    string,
    ReplaySubject<RemoteExecuteCommand>
  >();

  private readonly sessionWorkerMap = new Map<string, string>();

  /** In-flight tool runs (session id → worker), failed fast on disconnect. */
  private readonly toolRunWorkerMap = new Map<string, string>();

  /**
   * The worker each session's last push went to (every push path). Results
   * for the session are accepted only from it.
   */
  private readonly resultWorkerMap = new Map<string, string>();

  /**
   * Who each connected worker may serve: a workspace worker its own
   * workspace, a sandboxed global worker every workspace (see servesAgents).
   */
  private readonly workerScope = new Map<string, ConnectedWorker>();

  /** This process in `remote-execute:holder:*` marks. */
  private readonly instanceToken = randomUUID();
  /**
   * Each held stream's holder mark: `<instanceToken>:<streamId>:<registeredAtMs>`.
   * The time lets a refresh tell a newer stream elsewhere (yield) from an
   * older or vanished one (take the mark back).
   */
  private readonly holderMarks = new Map<
    string,
    { value: string; registeredAt: number }
  >();
  private holderRefresh?: NodeJS.Timeout;

  constructor(
    private readonly workersService: WorkersService,
    @InjectRepository(AgentConversation)
    private readonly conversationRepo: Repository<AgentConversation>,
    private readonly redisService: RedisService,
    private readonly connectorRegistry: ConnectorRegistryService,
  ) {}

  async onModuleInit(): Promise<void> {
    // RedisService fans every message to every callback: keep to our channel.
    await this.redisService.subscribe(
      REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL,
      (channel, message) => {
        if (channel === REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL) {
          this.handleBrowserCloseMessage(message);
        }
      },
    );
    await this.redisService.subscribe(
      REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
      (channel, message) => {
        if (channel === REMOTE_EXECUTE_BROWSER_CALL_CHANNEL) {
          void this.handleBrowserCallMessage(message);
        }
      },
    );
    this.holderRefresh = setInterval(() => {
      for (const workerId of this.workers.keys()) {
        if (this.isWorkerAlive(workerId)) void this.refreshHolder(workerId);
      }
    }, REMOTE_EXECUTE_HOLDER_REFRESH_MS);
    this.holderRefresh.unref();
  }

  private async markHolder(workerId: string, mark: string): Promise<void> {
    try {
      await this.redisService.setWithExpiry(
        holderKey(workerId),
        REMOTE_EXECUTE_HOLDER_TTL_S,
        mark,
      );
    } catch (err) {
      this.logger.warn(
        `Failed to mark this instance as the stream holder of worker ${workerId}: ${String(err)}`,
      );
    }
  }

  /**
   * Extends this stream's mark, or writes it back over a missing one, an
   * older stream's, or one without a time (written by an older core). A mark
   * of a stream registered later means the worker reconnected there: this
   * stream is stale, so it is ended for every push, and its cleanup leaves
   * the new holder's mark alone. A Redis error keeps the stream.
   */
  private async refreshHolder(workerId: string): Promise<void> {
    const subject = this.workers.get(workerId);
    const mark = this.holderMarks.get(workerId);
    if (!mark) return;
    let ours: boolean;
    try {
      ours = await this.redisService.setUnlessNewerStamp(
        holderKey(workerId),
        REMOTE_EXECUTE_HOLDER_TTL_S,
        mark.value,
        mark.registeredAt,
      );
    } catch (err) {
      this.logger.warn(
        `Failed to refresh the stream holder mark of worker ${workerId}: ${String(err)}`,
      );
      return;
    }
    if (ours) return;
    this.logger.warn(
      `Worker ${workerId} is held by another core instance now: closing its stale stream here`,
    );
    // Only the stream the refresh was for: a newer one here re-marks itself
    if (subject && this.workers.get(workerId) === subject) subject.complete();
  }

  /** Deletes only this stream's own mark. */
  private async releaseHolder(workerId: string, mark: string): Promise<void> {
    try {
      await this.redisService.deleteIfEquals(holderKey(workerId), mark);
    } catch (err) {
      this.logger.warn(
        `Failed to clear the stream holder mark of worker ${workerId}: ${String(err)}`,
      );
    }
  }

  /**
   * Browser calls and closes, before the local path: when the worker's
   * holder mark is now another instance's, the worker reconnected there and
   * this stream is stale (the refresh would see it within 10 s). Ends it at
   * once and returns true, so the caller forwards / fans out instead. A
   * missing or unreadable mark, ours, or another stream of this instance
   * keeps the local path (false); no local stream reads nothing.
   */
  async yieldIfHeldElsewhere(workerId: string): Promise<boolean> {
    const subject = this.workers.get(workerId);
    const mark = this.holderMarks.get(workerId);
    if (!subject || !mark) return false;
    let current: string | null;
    try {
      current = await this.redisService.get(holderKey(workerId));
    } catch (err) {
      this.logger.warn(
        `Failed to read the stream holder of worker ${workerId}: ${String(err)}`,
      );
      return false;
    }
    if (
      current === null ||
      current === mark.value ||
      current.split(':')[0] === this.instanceToken
    ) {
      return false;
    }
    if (
      compareStampedMark(current, mark.value, mark.registeredAt) !== 'newer'
    ) {
      // An older stream's mark, or an older core's: this stream is the live
      // one, so put its mark back now rather than at the next refresh
      void this.refreshHolder(workerId);
      return false;
    }
    this.logger.warn(
      `Worker ${workerId} is held by another core instance now: closing its stale stream here`,
    );
    // Only the stream checked: a newer one here re-marks itself
    if (this.workers.get(workerId) === subject) subject.complete();
    return true;
  }

  /**
   * Another live instance holds the worker's stream. A Redis error, no mark,
   * or this instance's own leftover mark all read as "nobody": the caller
   * then falls back to a local worker, as before.
   */
  private async heldElsewhere(workerId: string): Promise<boolean> {
    try {
      const holder = await this.redisService.get(holderKey(workerId));
      // Any stream of this instance, current or leftover, is not elsewhere
      return holder !== null && holder.split(':')[0] !== this.instanceToken;
    } catch (err) {
      this.logger.warn(
        `Failed to read the stream holder of worker ${workerId}: ${String(err)}`,
      );
      return false;
    }
  }

  registerWorker(
    worker: WorkerInstance,
    options: RegisterWorkerOptions = {},
  ): WorkerRegistration {
    const connected: ConnectedWorker = {
      workspaceId: worker.workspaceId ?? worker.workspace?.id ?? null,
      scope: worker.scope,
      type: worker.type,
      sandboxed: options.sandboxed === true,
    };
    const logFlagError = (err: unknown) =>
      this.logger.warn(
        `Failed to update agent mode of worker ${worker.id}: ${String(err)}`,
      );
    if (servesAgents(connected)) {
      void this.workersService.enableAgentMode(worker.id).catch(logFlagError);
    } else {
      // A stale flag would still list it to agents and admit it as a pin
      void this.workersService
        .setAgentMode(worker.id, false)
        .catch(logFlagError);
      if (isGlobalWorker(connected)) {
        this.logger.warn(
          `Global worker ${worker.id} subscribed without an agent sandbox — it serves no agents`,
        );
      }
    }
    this.workerScope.set(worker.id, connected);

    const subject = new ReplaySubject<RemoteExecuteCommand>(1);
    this.workers.set(worker.id, subject);
    const registeredAt = Date.now();
    const mark = `${this.instanceToken}:${randomUUID()}:${registeredAt}`;
    this.holderMarks.set(worker.id, { value: mark, registeredAt });
    void this.markHolder(worker.id, mark);

    const workerId = worker.id;
    const cleanup = () => {
      const currentSubject = this.workers.get(workerId);
      if (currentSubject === subject) {
        this.handleWorkerDisconnect(workerId);
        this.workers.delete(workerId);
        this.workerScope.delete(workerId);
        this.holderMarks.delete(workerId);
        void this.releaseHolder(workerId, mark);
        this.logger.log(`Worker ${workerId} disconnected, cleaned up`);
      } else {
        this.logger.verbose(
          `Worker ${workerId} stream finalized but a newer subscription exists — skipping cleanup`,
        );
      }
    };

    const ping = options.keepalive
      ? setInterval(
          () =>
            subject.next({
              id: '',
              workerId: '',
              type: REMOTE_EXECUTE_EVENT_PING,
              sessionId: '',
              command: '',
            }),
          REMOTE_EXECUTE_PING_INTERVAL_MS,
        )
      : undefined;

    const observable = subject.asObservable().pipe(
      finalize(() => {
        clearInterval(ping);
        cleanup();
      }),
    );

    return { subject, observable };
  }

  getWorkerSubject(
    workerId: string,
  ): ReplaySubject<RemoteExecuteCommand> | undefined {
    return this.workers.get(workerId);
  }

  /**
   * Ends a removed worker's subscribe stream on this instance, so agents stop
   * pushing to it at once instead of until the worker drops the stream. The
   * stream's own finalize runs the usual disconnect cleanup. A stream held by
   * another instance stays open until the worker drops it, but every guarded
   * call (results, job claims) is refused once the token cache expires.
   */
  disconnectWorker(workerId: string): void {
    this.workers.get(workerId)?.complete();
  }

  private isWorkerAlive(workerId: string): boolean {
    const subject = this.workers.get(workerId);
    return subject !== undefined && !subject.closed;
  }

  private static readonly CONV_WORKER_TTL = 86_400; // 1 day in seconds

  /**
   * Reads the cached worker ID for a conversation from Redis.
   * Returns null if no cache entry exists or on error.
   */
  private async getCachedConversationWorker(
    conversationId: string,
  ): Promise<string | null> {
    try {
      return await this.redisService.get(`agent:conv:worker:${conversationId}`);
    } catch (err) {
      this.logger.warn(
        `[RedisCache] Failed to read cached worker for ${conversationId}: ${String(err)}`,
      );
      return null;
    }
  }

  /**
   * Writes the conversation-to-worker mapping to Redis with 1-day TTL.
   * Fire-and-forget: non-blocking, failures are logged but do not block command push.
   */
  private async cacheConversationWorker(
    conversationId: string,
    workerId: string,
  ): Promise<void> {
    try {
      await this.redisService.setex(
        `agent:conv:worker:${conversationId}`,
        RemoteExecuteSubscribeService.CONV_WORKER_TTL,
        workerId,
      );
    } catch (err) {
      this.logger.warn(
        `[RedisCache] Failed to cache worker ${workerId} for conversation ${conversationId}: ${String(err)}`,
      );
    }
  }

  /**
   * Deletes the Redis cache entry for a conversation-to-worker mapping.
   */
  private async deleteCachedConversationWorker(
    conversationId: string,
  ): Promise<void> {
    try {
      await this.redisService.del(`agent:conv:worker:${conversationId}`);
    } catch (err) {
      this.logger.warn(
        `[RedisCache] Failed to delete cached worker for conversation ${conversationId}: ${String(err)}`,
      );
    }
  }

  /**
   * True when `workerId` is online for agents of `workspaceId` right now: its
   * RemoteExecute stream is open and it may serve the workspace. The worker
   * pickers list and accept only these, so a user can never choose a worker
   * that could not run the command.
   */
  isAgentReady(workerId: string, workspaceId: string): boolean {
    return this.canServe(workerId, workspaceId);
  }

  /** A connected worker of this workspace, or a connected sandboxed global one. */
  private canServe(workerId: string, workspaceId: string): boolean {
    const connected = this.workerScope.get(workerId);
    if (!connected || !this.isWorkerAlive(workerId)) return false;
    if (!servesAgents(connected)) return false;
    return isGlobalWorker(connected) || connected.workspaceId === workspaceId;
  }

  /** A connected worker that is not a shared global one. */
  private isWorkspaceWorker(workerId: string): boolean {
    const connected = this.workerScope.get(workerId);
    return connected !== undefined && !isGlobalWorker(connected);
  }

  /** Prefers the workspace's own workers; falls back to a global one. */
  private getNextAvailableWorker(workspaceId: string): string | null {
    return this.availableWorkers(workspaceId)[0] ?? null;
  }

  /** Every worker that can serve the workspace now: its own first, then global ones. */
  private availableWorkers(workspaceId: string): string[] {
    const own: string[] = [];
    const global: string[] = [];
    for (const workerId of this.workers.keys()) {
      if (!this.canServe(workerId, workspaceId)) continue;
      const connected = this.workerScope.get(workerId);
      (connected && !isGlobalWorker(connected) ? own : global).push(workerId);
    }
    return [...own, ...global];
  }

  private async firstAccepted(
    workspaceId: string,
    accept: (workerId: string) => Promise<boolean>,
  ): Promise<string | null> {
    for (const workerId of this.availableWorkers(workspaceId)) {
      if (await accept(workerId)) return workerId;
    }
    return null;
  }

  getOrAssignWorker(sessionId: string, workspaceId: string): string | null {
    const existingWorkerId = this.sessionWorkerMap.get(sessionId);
    if (existingWorkerId && this.canServe(existingWorkerId, workspaceId)) {
      return existingWorkerId;
    }
    this.sessionWorkerMap.delete(sessionId);

    const workerId = this.getNextAvailableWorker(workspaceId);
    if (workerId) {
      this.sessionWorkerMap.set(sessionId, workerId);
    }
    return workerId;
  }

  pushCommand(
    workerId: string,
    sessionId: string,
    command: string,
    interceptTls = false,
  ): RemoteExecuteCommand | null {
    const subject = this.workers.get(workerId);
    if (!subject || subject.closed) {
      this.logger.warn(`Worker ${workerId} is not subscribed or stream closed`);
      return null;
    }

    const payload: RemoteExecuteCommand = {
      id: nanoid(),
      workerId,
      type: 2, // REMOTE_EXECUTE_SUBSCRIBE_EVENT_COMMAND
      sessionId,
      command,
      interceptTls,
    };

    this.resultWorkerMap.set(sessionId, workerId);
    subject.next(payload);
    return payload;
  }

  /**
   * One agent browser call. `id` is also the event's session id: the worker
   * answers on `remote-execute:results:<id>`, so calls to the same browser
   * session never share a result channel. False when the worker's stream is
   * not on this instance.
   */
  pushBrowserCall(call: BrowserCallPush): boolean {
    const subject = this.workers.get(call.workerId);
    if (!subject || subject.closed) {
      this.logger.warn(
        `Worker ${call.workerId} is not subscribed or stream closed`,
      );
      return false;
    }
    this.resultWorkerMap.set(call.id, call.workerId);
    subject.next({
      id: call.id,
      workerId: call.workerId,
      type: REMOTE_EXECUTE_EVENT_BROWSER_CALL,
      sessionId: call.id,
      command: '',
      browserSession: call.sessionKey,
      browserRequest: call.body,
      browserLiveView: call.liveView,
      browserImage: call.image,
      browserWorkspaceId: call.workspaceId,
      // A shared global worker caps browsers per workspace; a workspace's
      // own worker gives that workspace all of them.
      browserWorkspaceWorker: this.isWorkspaceWorker(call.workerId),
    });
    return true;
  }

  /**
   * Sends a browser call to the instance holding the worker's stream
   * ("broadcast, holder acts", like the close). True once published: whether
   * anyone acts shows only in the results, so a call nobody pushes ends in
   * the caller's timeout. False when the publish failed.
   */
  async forwardBrowserCall(call: BrowserCallPush): Promise<boolean> {
    const message: ForwardedBrowserCall = {
      workerId: call.workerId,
      id: call.id,
      sessionKey: call.sessionKey,
      body: call.body.toString('base64'),
      liveView: call.liveView,
      workspaceId: call.workspaceId,
    };
    try {
      await this.redisService.publish(
        REMOTE_EXECUTE_BROWSER_CALL_CHANNEL,
        JSON.stringify(message),
      );
    } catch (err) {
      this.logger.warn(
        `Failed to forward a browser call to worker ${call.workerId}: ${String(err)}`,
      );
      return false;
    }
    // A result that lands on this instance must still come from that worker
    this.resultWorkerMap.set(call.id, call.workerId);
    return true;
  }

  /**
   * The caller gives up on a forwarded call without a receipt. True only
   * when it settled the call first, so the holder will never push it; false
   * when the holder accepted it, or when Redis cannot tell.
   */
  async abandonForwardedBrowserCall(id: string): Promise<boolean> {
    try {
      return await this.redisService.setIfAbsent(
        forwardedCallKey(id),
        'abandoned',
        FORWARDED_CALL_CLAIM_TTL_S,
      );
    } catch (err) {
      this.logger.warn(
        `Cannot settle forwarded browser call ${id}: ${String(err)}`,
      );
      return false;
    }
  }

  private async handleBrowserCallMessage(message: string): Promise<void> {
    let event: Partial<ForwardedBrowserCall>;
    try {
      event = JSON.parse(message) as Partial<ForwardedBrowserCall>;
    } catch {
      this.logger.warn('Discarding a malformed forwarded browser call');
      return;
    }
    const { workerId, id, sessionKey, body, liveView, workspaceId } =
      event ?? {};
    if (
      typeof workerId !== 'string' ||
      typeof id !== 'string' ||
      typeof sessionKey !== 'string' ||
      typeof body !== 'string' ||
      typeof workspaceId !== 'string' ||
      !id ||
      !sessionKey
    ) {
      return;
    }
    // Every other instance drops it: only the stream holder delivers, and
    // only to a worker that may serve the call's workspace (the Redis
    // message is not trusted further than the caller's own pick).
    if (!this.canServe(workerId, workspaceId)) return;
    const image = this.connectorRegistry.getAgentBrowser()?.image;
    if (!image) {
      this.logger.warn(
        `Dropping a forwarded browser call for worker ${workerId}: no agent browser in this instance's connector manifest`,
      );
      return;
    }
    const mark = this.holderMarks.get(workerId);
    if (!mark) return;
    let claim: 'set' | 'exists' | 'guard-mismatch';
    try {
      // Only the stream named by the holder mark claims: a stale (half-open)
      // stream here must not take the call from the worker's live one.
      claim = await this.redisService.setIfAbsentWhileEquals(
        holderKey(workerId),
        mark.value,
        forwardedCallKey(id),
        'accepted',
        FORWARDED_CALL_CLAIM_TTL_S,
      );
    } catch (err) {
      this.logger.warn(
        `Dropping forwarded browser call ${id}: cannot claim it (${String(err)})`,
      );
      return;
    }
    // Not the holder: the instance whose mark it is acts. Exists: the caller
    // already reported it as never sent.
    if (claim !== 'set') return;
    const pushed = this.pushBrowserCall({
      workerId,
      id,
      sessionKey,
      image,
      body: Buffer.from(body, 'base64'),
      liveView: liveView === true,
      workspaceId,
    });
    if (!pushed) {
      // The stream went away during the claim: let the caller settle it
      await this.redisService
        .deleteIfEquals(forwardedCallKey(id), 'accepted')
        .catch((err: unknown) => {
          this.logger.warn(
            `Failed to release forwarded browser call ${id}: ${String(err)}`,
          );
        });
      return;
    }
    // The caller waits briefly for this: without it the call never reached
    // the worker, so its retry may run it again.
    this.redisService
      .publish(
        `remote-execute:results:${id}`,
        JSON.stringify({ id, sessionId: id, type: REMOTE_EXECUTE_ACCEPTED }),
      )
      .catch((err: unknown) => {
        this.logger.warn(
          `Failed to acknowledge forwarded browser call ${id}: ${String(err)}`,
        );
      });
    // The caller's instance collects the results and clears its own entry;
    // this one would otherwise keep the call's until the worker disconnects.
    setTimeout(() => {
      if (this.resultWorkerMap.get(id) === workerId) {
        this.resultWorkerMap.delete(id);
      }
    }, FORWARDED_CALL_RESULT_TTL_MS).unref();
  }

  /**
   * Tells the worker to stop a browser session. No reply comes back. When
   * another instance holds the worker's stream the close is fanned out on
   * REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL and that instance pushes it
   * ("broadcast, holder acts", as WorkerStreamRegistry does for cancels).
   */
  async pushBrowserClose(
    workerId: string,
    sessionKey: string,
    workspaceId: string,
  ): Promise<void> {
    if (
      !(await this.yieldIfHeldElsewhere(workerId)) &&
      this.deliverBrowserClose(workerId, sessionKey, workspaceId)
    ) {
      return;
    }
    this.logger.warn(
      `Worker ${workerId} has no stream on this instance: fanning out the browser close`,
    );
    const event: BrowserCloseEvent = { workerId, sessionKey, workspaceId };
    await this.redisService.publish(
      REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL,
      JSON.stringify(event),
    );
  }

  private deliverBrowserClose(
    workerId: string,
    sessionKey: string,
    workspaceId: string,
  ): boolean {
    const subject = this.workers.get(workerId);
    if (!subject || subject.closed) return false;
    subject.next({
      id: nanoid(),
      workerId,
      type: REMOTE_EXECUTE_EVENT_BROWSER_CLOSE,
      sessionId: '',
      command: '',
      browserSession: sessionKey,
      browserWorkspaceId: workspaceId,
    });
    return true;
  }

  private handleBrowserCloseMessage(message: string): void {
    let event: Partial<BrowserCloseEvent>;
    try {
      event = JSON.parse(message) as Partial<BrowserCloseEvent>;
    } catch {
      this.logger.warn('Discarding a malformed browser close event');
      return;
    }
    if (
      !event?.workerId ||
      !event.sessionKey ||
      typeof event.workspaceId !== 'string'
    ) {
      return;
    }
    // Every other instance drops it: only the stream holder delivers.
    this.deliverBrowserClose(
      event.workerId,
      event.sessionKey,
      event.workspaceId,
    );
  }

  /**
   * The worker the conversation is pinned to (Redis, then Postgres), with no
   * fallback: a browser session lives only on the worker that served it.
   * Null when unpinned or the pin is not an agent worker of the workspace.
   */
  async findConversationPin(
    conversationId: string,
    workspaceId: string,
  ): Promise<string | null> {
    const cached = await this.getCachedConversationWorker(conversationId);
    const pinned =
      cached ??
      (
        await this.conversationRepo.findOne({
          where: { id: conversationId },
          select: ['id', 'workerId'],
        })
      )?.workerId;
    if (!pinned) return null;
    const inScope = await this.workersService.isAgentWorkerForWorkspace(
      pinned,
      workspaceId,
    );
    return inScope ? pinned : null;
  }

  /**
   * Read from the database, not the cached worker entity: a worker upgraded
   * and restarted within the token cache window would otherwise be refused.
   */
  workerSupportsBrowser(workerId: string): Promise<boolean> {
    return this.workersService.supportsObscuraBrowser(workerId);
  }

  pushToolRun(
    workerId: string,
    sessionId: string,
    toolRun: ToolRunPayload,
  ): RemoteExecuteCommand | null {
    const subject = this.workers.get(workerId);
    if (!subject || subject.closed) {
      this.logger.warn(`Worker ${workerId} is not subscribed or stream closed`);
      return null;
    }
    const payload: RemoteExecuteCommand = {
      id: nanoid(),
      workerId,
      type: 3, // REMOTE_EXECUTE_SUBSCRIBE_EVENT_RUN_TOOL
      sessionId,
      command: '',
      toolRun,
    };
    this.resultWorkerMap.set(sessionId, workerId);
    subject.next(payload);
    this.toolRunWorkerMap.set(sessionId, workerId);
    return payload;
  }

  /** Tells the worker to kill the tool run or shell command of this session. */
  pushCancelToolRun(workerId: string, sessionId: string): void {
    const subject = this.workers.get(workerId);
    if (!subject || subject.closed) return;
    subject.next({
      id: nanoid(),
      workerId,
      type: 4, // REMOTE_EXECUTE_SUBSCRIBE_EVENT_CANCEL_TOOL
      sessionId,
      command: '',
    });
  }

  pushCommandWithSession(
    sessionId: string,
    command: string,
    workspaceId: string,
  ): RemoteExecuteCommand | null {
    const workerId = this.getOrAssignWorker(sessionId, workspaceId);
    return workerId
      ? this.pushCommand(workerId, sessionId, command, false)
      : null;
  }

  /**
   * `beforePush` runs with the picked worker before the command reaches it,
   * so whatever the worker reports for the session (HTTP logs) can never
   * arrive before core knows the session. It resolves false when the session
   * could not be recorded: nothing would store intercepted rows, so the
   * command then runs without TLS interception.
   */
  async pushCommandWithConversation(
    conversationId: string,
    workspaceId: string,
    sessionId: string,
    command: string,
    beforePush?: (workerId: string) => Promise<boolean>,
    opts?: RemoteCommandOptions,
  ): Promise<RemoteExecuteCommand | null> {
    const interceptTls = opts?.interceptTls ?? false;
    if (!conversationId) {
      const workerId = this.getOrAssignWorker(sessionId, workspaceId);
      if (!workerId) return null;
      const logged = (await beforePush?.(workerId)) ?? true;
      return this.pushCommand(
        workerId,
        sessionId,
        command,
        interceptTls && logged,
      );
    }
    const pick = await this.pickConversationWorker(conversationId, workspaceId);
    if (!pick) return null;
    const logged = (await beforePush?.(pick.workerId)) ?? true;
    const pushed = this.pushCommand(
      pick.workerId,
      sessionId,
      command,
      interceptTls && logged,
    );
    if (pushed && pick.pin) {
      // First writer wins: a pin a browser call claimed meanwhile stays (a
      // lost claim leaves this command where it already runs)
      await this.claimConversationPin(
        conversationId,
        pick.workerId,
        pick.replaces,
      );
    }
    return pushed;
  }

  /**
   * The worker to serve a conversation's next push: Redis pin → Postgres pin
   * → a connected worker of the workspace, else a global one. Nothing new is persisted here:
   * when `pin` is set the caller claims the fallback as the pin with
   * claimConversationPin (first writer wins): commands and tool runs once
   * their push succeeded, so a failed push never pins a dead worker; browser
   * calls before the push.
   * A pin that fails the scope rule (another workspace's worker) is cleared; an
   * in-scope pin whose worker is merely offline is kept — a fallback serves
   * this push only. `accept` ranks fallbacks only (a pin always wins): the
   * first available worker it accepts is used, else the usual pick, so a
   * capability check can still refuse with its own message.
   * With `allowRemote` (browser calls only) an in-scope pin whose stream
   * another instance holds is returned as `remote` instead of a fallback.
   */
  async pickConversationWorker(
    conversationId: string,
    workspaceId: string,
    accept?: (workerId: string) => Promise<boolean>,
    { allowRemote = false }: PickConversationWorkerOptions = {},
  ): Promise<ConversationWorkerPick | null> {
    const remotePin = async (workerId: string) =>
      allowRemote &&
      (await this.heldElsewhere(workerId)) &&
      (await this.workersService.isAgentWorkerForWorkspace(
        workerId,
        workspaceId,
      ));

    const cachedWorkerId =
      await this.getCachedConversationWorker(conversationId);
    if (cachedWorkerId && this.canServe(cachedWorkerId, workspaceId)) {
      return { workerId: cachedWorkerId, pin: false };
    }
    if (cachedWorkerId && (await remotePin(cachedWorkerId))) {
      return { workerId: cachedWorkerId, pin: false, remote: true };
    }
    if (cachedWorkerId) {
      await this.deleteCachedConversationWorker(conversationId);
    }

    const conversation = await this.conversationRepo.findOne({
      where: { id: conversationId },
      select: ['id', 'workerId'],
    });
    const pinned = conversation?.workerId;
    if (pinned && this.canServe(pinned, workspaceId)) {
      void this.cacheConversationWorker(conversationId, pinned);
      return { workerId: pinned, pin: false };
    }
    if (pinned && (await remotePin(pinned))) {
      void this.cacheConversationWorker(conversationId, pinned);
      return { workerId: pinned, pin: false, remote: true };
    }

    const pinInScope =
      !!pinned &&
      (await this.workersService.isAgentWorkerForWorkspace(
        pinned,
        workspaceId,
      ));
    const workerId =
      (accept && (await this.firstAccepted(workspaceId, accept))) ||
      this.getNextAvailableWorker(workspaceId);
    if (!workerId) {
      if (pinned && !pinInScope) {
        await this.clearConversationPin(conversationId, pinned);
      }
      return null;
    }
    return {
      workerId,
      pin: !!conversation && !pinInScope,
      ...(pinned && !pinInScope ? { replaces: pinned } : {}),
    };
  }

  /**
   * Pins workerId only while the conversation has no pin, or still the
   * out-of-scope one the pick saw (`replaces`): of two concurrent first
   * calls, on any instances, the first writer wins and the other sees false.
   * Caches the pin only on a win.
   */
  async claimConversationPin(
    conversationId: string,
    workerId: string,
    replaces?: string,
  ): Promise<boolean> {
    const result = await this.conversationPinUpdate(conversationId, workerId, [
      null,
      ...(replaces ? [replaces] : []),
    ]).execute();
    if (!result.affected) return false;
    void this.cacheConversationWorker(conversationId, workerId);
    this.logger.log(
      `[StickyWorker] Claimed worker ${workerId} for conversation ${conversationId}`,
    );
    return true;
  }

  /** Clears the pin only while it is still `pinned`, the one checked. */
  private async clearConversationPin(
    conversationId: string,
    pinned: string,
  ): Promise<void> {
    await this.conversationPinUpdate(conversationId, null, [pinned]).execute();
  }

  /**
   * `UPDATE agent_conversations SET workerId` for the conversation, only
   * while its pin is one of `current` (null = no pin). Never without that
   * condition: concurrent pins on other instances must not be overwritten.
   */
  conversationPinUpdate(
    conversationId: string,
    workerId: string | null,
    current: Array<string | null>,
  ) {
    if (!conversationId || current.length === 0) {
      throw new Error('a conversation pin update needs its current value');
    }
    return this.conversationRepo
      .createQueryBuilder()
      .update(AgentConversation)
      .set({ workerId: workerId as string })
      .where(
        current.map((pin) => ({
          id: conversationId,
          workerId: pin === null ? IsNull() : pin,
        })),
      );
  }

  removeSession(sessionId: string): void {
    this.sessionWorkerMap.delete(sessionId);
    this.toolRunWorkerMap.delete(sessionId);
    this.resultWorkerMap.delete(sessionId);
  }

  /**
   * Whether a result for this session may come from this worker: only the
   * worker its last push went to. A session with no recorded push (already
   * finished, or pushed before a restart) is accepted as before.
   */
  isResultFromAssignedWorker(sessionId: string, workerId: string): boolean {
    const assigned = this.resultWorkerMap.get(sessionId);
    return assigned === undefined || assigned === workerId;
  }

  getSessionWorkerId(sessionId: string): string | undefined {
    return this.sessionWorkerMap.get(sessionId);
  }

  private handleWorkerDisconnect(workerId: string): void {
    const affectedSessions: string[] = [];

    for (const [sessionId, wId] of this.sessionWorkerMap) {
      if (wId === workerId) {
        affectedSessions.push(sessionId);
      }
    }

    for (const sessionId of affectedSessions) {
      this.sessionWorkerMap.delete(sessionId);
      this.logger.warn(
        `Session ${sessionId} lost its worker ${workerId} due to disconnection`,
      );
    }

    for (const [sessionId, wId] of this.resultWorkerMap) {
      if (wId === workerId) this.resultWorkerMap.delete(sessionId);
    }

    // A tool run's waiter would otherwise block until its timeout: end it now
    // with the same ERROR event the worker would have sent.
    for (const [sessionId, wId] of this.toolRunWorkerMap) {
      if (wId !== workerId) continue;
      this.toolRunWorkerMap.delete(sessionId);
      void this.redisService
        .publish(
          `remote-execute:results:${sessionId}`,
          JSON.stringify({
            id: '',
            sessionId,
            type: 4, // REMOTE_EXECUTE_RESULT_ERROR
            data: 'worker disconnected during the tool run',
            exitCode: 0,
          }),
        )
        .catch((err: unknown) => {
          this.logger.warn(
            `Failed to fail tool run ${sessionId} on disconnect: ${String(err)}`,
          );
        });
    }
  }

  onModuleDestroy() {
    clearInterval(this.holderRefresh);
    for (const [workerId, mark] of this.holderMarks) {
      void this.releaseHolder(workerId, mark.value);
    }
    this.holderMarks.clear();
    for (const subject of this.workers.values()) {
      subject.complete();
    }
    this.workers.clear();
    this.workerScope.clear();
    this.sessionWorkerMap.clear();
    this.toolRunWorkerMap.clear();
    this.resultWorkerMap.clear();
    void this.redisService
      .unsubscribe(REMOTE_EXECUTE_BROWSER_CLOSE_CHANNEL)
      .catch(() => undefined);
  }
}
