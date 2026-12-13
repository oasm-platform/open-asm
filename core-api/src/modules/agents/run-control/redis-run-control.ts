import { RedisService } from '@/services/redis/redis.service';
import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  LEASE_RELEASE_SCRIPT,
  LEASE_RENEW_MS,
  LEASE_RENEW_SCRIPT,
  LEASE_TTL_MS,
  RUN_STOP_CHANNEL,
  RunControl,
  STOP_FLAG_TTL_S,
  leaseKey,
  stopKey,
} from './run-control';

/** A run this instance executes */
interface LocalRun {
  controller: AbortController;
  /** Identifies this run in the lease, so a superseded run can tell it lost */
  token: string;
  lastRenewedAt: number;
  timer: NodeJS.Timeout;
  /** A renewal is still waiting on Redis: the next tick must not pile on */
  renewing: boolean;
}

/** Stops one run, named by its lease token */
interface StopMessage {
  conversationId: string;
  token: string;
}

function isStopMessage(value: unknown): value is StopMessage {
  if (typeof value !== 'object' || value === null) return false;
  const { conversationId, token } = value as Record<string, unknown>;
  return typeof conversationId === 'string' && typeof token === 'string';
}

/**
 * Run control on Redis. Each run holds a lease (`agents:run:lease:<id>` =
 * the run's token, renewed while it lives) so any instance can tell a run is
 * in progress and a crashed one disappears after `LEASE_TTL_MS`. A stop from
 * another instance is a pub/sub message, backed by a stop flag the run looks
 * for at every renewal in case the message was lost. Both name the run by its
 * token, so a stop decided for one run can never hit the next.
 */
@Injectable()
export class RedisRunControl
  extends RunControl
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RedisRunControl.name);
  private readonly runs = new Map<string, LocalRun>();
  // `RedisService.subscribe` hangs the callback on the connection's 'message'
  // event, so it also hears every other channel: filter by channel
  private readonly onStopMessage = (channel: string, message: string) => {
    if (channel === RUN_STOP_CHANNEL) this.handleStopMessage(message);
  };

  constructor(private readonly redis: RedisService) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.redis.subscribe(RUN_STOP_CHANNEL, this.onStopMessage);
  }

  async onModuleDestroy(): Promise<void> {
    const leases = [...this.runs.entries()];
    for (const [, run] of leases) clearInterval(run.timer);
    this.runs.clear();
    // The process is going away: do not leave its runs looking alive until
    // the lease runs out
    await Promise.allSettled(
      leases.map(([conversationId, run]) =>
        this.releaseLease(conversationId, run.token),
      ),
    );
    await this.redis
      .unsubscribe(RUN_STOP_CHANNEL, this.onStopMessage)
      .catch(() => undefined);
  }

  async register(
    conversationId: string,
    controller: AbortController,
  ): Promise<void> {
    const previous = this.runs.get(conversationId);
    if (previous && previous.controller !== controller) {
      clearInterval(previous.timer);
      previous.controller.abort();
    }

    const token = randomUUID();
    const client = this.redis.cacheClient;
    // Rejects when Redis is unreachable: a run nobody could stop must not start
    const holder = await client.set(
      leaseKey(conversationId),
      token,
      'PX',
      LEASE_TTL_MS,
      'GET',
    );
    if (holder && holder !== previous?.token) {
      // Held by a run on another instance (or one that just crashed)
      await this.publishStop({ conversationId, token: holder }).catch(
        (error) =>
          this.logger.warn(
            `Could not tell the previous run of ${conversationId} to stop: ${String(error)}`,
          ),
      );
    }

    const run: LocalRun = {
      controller,
      token,
      lastRenewedAt: Date.now(),
      timer: setInterval(() => void this.renew(conversationId), LEASE_RENEW_MS),
      renewing: false,
    };
    run.timer.unref();
    this.runs.set(conversationId, run);
  }

  async clear(
    conversationId: string,
    controller: AbortController,
  ): Promise<void> {
    const run = this.runs.get(conversationId);
    if (run?.controller !== controller) return;
    clearInterval(run.timer);
    this.runs.delete(conversationId);
    await this.releaseLease(conversationId, run.token);
    await this.redis.cacheClient
      .del(stopKey(conversationId, run.token))
      .catch(() => 0);
  }

  async abort(conversationId: string): Promise<boolean> {
    const local = this.runs.get(conversationId);
    const client = this.redis.cacheClient;

    let holder: string | null;
    try {
      holder = await client.get(leaseKey(conversationId));
    } catch (error) {
      // Redis is out of reach, but a run of this instance can still be stopped
      if (local) return this.abortLocal(local);
      throw error;
    }

    // The lease says whose run is current. A run of this instance that was
    // superseded is only winding down: the live one is elsewhere
    if (local && (holder === null || holder === local.token)) {
      return this.abortLocal(local);
    }
    if (holder === null) return false;

    // NX: a second stop of the same run reports "already requested"
    const requested = await client.set(
      stopKey(conversationId, holder),
      '1',
      'EX',
      STOP_FLAG_TTL_S,
      'NX',
    );
    if (requested !== 'OK') return false;
    await this.publishStop({ conversationId, token: holder });
    return true;
  }

  private abortLocal(run: LocalRun): boolean {
    if (run.controller.signal.aborted) return false;
    run.controller.abort();
    return true;
  }

  async isActive(conversationId: string): Promise<boolean> {
    try {
      return (
        (await this.redis.cacheClient.exists(leaseKey(conversationId))) > 0 ||
        this.runs.has(conversationId)
      );
    } catch (error) {
      this.logger.warn(`Could not read the run lease: ${String(error)}`);
      return this.runs.has(conversationId);
    }
  }

  private async renew(conversationId: string): Promise<void> {
    const run = this.runs.get(conversationId);
    if (!run || run.controller.signal.aborted) return;
    // Checked before anything is sent: a Redis call that hangs instead of
    // failing must not keep a run alive that other instances already see as gone
    if (Date.now() - run.lastRenewedAt >= LEASE_TTL_MS) {
      this.stopRun(conversationId, run, 'its lease could not be renewed');
      return;
    }
    if (run.renewing) return;
    run.renewing = true;
    try {
      const client = this.redis.cacheClient;
      const outcome = Number(
        await client.eval(
          LEASE_RENEW_SCRIPT,
          1,
          leaseKey(conversationId),
          run.token,
          LEASE_TTL_MS,
        ),
      );
      if (outcome === 0) {
        // Another run took the conversation over
        this.stopRun(conversationId, run, 'its lease went to a newer run');
        return;
      }
      run.lastRenewedAt = Date.now();
      if ((await client.exists(stopKey(conversationId, run.token))) > 0) {
        this.stopRun(conversationId, run, 'a stop was requested');
      }
    } catch (error) {
      // Not yet: the run is stopped once a full lease period passes unrenewed
      this.logger.warn(
        `Could not renew the run lease of ${conversationId}: ${String(error)}`,
      );
    } finally {
      run.renewing = false;
    }
  }

  private stopRun(conversationId: string, run: LocalRun, reason: string): void {
    this.logger.warn(`Stopping run of ${conversationId}: ${reason}`);
    clearInterval(run.timer);
    run.controller.abort();
  }

  private handleStopMessage(message: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (!isStopMessage(parsed)) return;
    const run = this.runs.get(parsed.conversationId);
    if (run?.token !== parsed.token) return;
    run.controller.abort();
  }

  private async publishStop(message: StopMessage): Promise<void> {
    await this.redis.publish(RUN_STOP_CHANNEL, JSON.stringify(message));
  }

  private async releaseLease(
    conversationId: string,
    token: string,
  ): Promise<void> {
    try {
      await this.redis.cacheClient.eval(
        LEASE_RELEASE_SCRIPT,
        1,
        leaseKey(conversationId),
        token,
      );
    } catch (error) {
      // The lease expires on its own
      this.logger.warn(
        `Could not release the run lease of ${conversationId}: ${String(error)}`,
      );
    }
  }
}
