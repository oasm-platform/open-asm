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
}

interface StopMessage {
  conversationId: string;
  /** Only this run; absent = whatever run the conversation has here */
  token?: string;
}

/**
 * Run control on Redis. Each run holds a lease (`agents:run:lease:<id>` =
 * the run's token, renewed while it lives) so any instance can tell a run is
 * in progress and a crashed one disappears after `LEASE_TTL_MS`. A stop from
 * another instance is a pub/sub message, backed by a stop flag the run looks
 * for at every renewal in case the message was lost.
 */
@Injectable()
export class RedisRunControl
  extends RunControl
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RedisRunControl.name);
  private readonly runs = new Map<string, LocalRun>();
  private readonly onStopMessage = (_channel: string, message: string) =>
    this.handleStopMessage(message);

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
    // A stop aimed at the previous run must not hit this one
    await client.del(stopKey(conversationId));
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
    await this.redis.cacheClient.del(stopKey(conversationId)).catch(() => 0);
  }

  async abort(conversationId: string): Promise<boolean> {
    const local = this.runs.get(conversationId);
    if (local) {
      if (local.controller.signal.aborted) return false;
      local.controller.abort();
      return true;
    }

    const client = this.redis.cacheClient;
    if ((await client.exists(leaseKey(conversationId))) === 0) return false;
    // NX: a second stop of the same run reports "already requested"
    const requested = await client.set(
      stopKey(conversationId),
      '1',
      'EX',
      STOP_FLAG_TTL_S,
      'NX',
    );
    if (requested !== 'OK') return false;
    await this.publishStop({ conversationId });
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
      if ((await client.exists(stopKey(conversationId))) > 0) {
        this.stopRun(conversationId, run, 'a stop was requested');
      }
    } catch (error) {
      if (Date.now() - run.lastRenewedAt >= LEASE_TTL_MS) {
        // Other instances already see the run as gone: fail closed
        this.stopRun(conversationId, run, `Redis is unreachable: ${String(error)}`);
      }
    }
  }

  private stopRun(conversationId: string, run: LocalRun, reason: string): void {
    this.logger.warn(`Stopping run of ${conversationId}: ${reason}`);
    clearInterval(run.timer);
    run.controller.abort();
  }

  private handleStopMessage(message: string): void {
    let parsed: StopMessage;
    try {
      parsed = JSON.parse(message) as StopMessage;
    } catch {
      return;
    }
    const run = this.runs.get(parsed.conversationId);
    if (!run) return;
    if (parsed.token && parsed.token !== run.token) return;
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
