import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Subject } from 'rxjs';
import { In, Repository } from 'typeorm';
import { RedisService } from '@/services/redis/redis.service';
import { JobStatus, WorkerScope } from '@/common/enums/enum';
import { Job } from '../jobs-registry/entities/job.entity';

/**
 * Redis channel carrying "stop this job" events. Published by
 * JobsRegistryService when a job is cancelled, consumed by every core-api
 * instance: only the one that actually holds the worker's stream delivers it.
 */
export const WORKER_STREAM_CANCEL_CHANNEL = 'worker:stream:cancel';

/**
 * Redis channel carrying "new jobs are claimable in this workspace" hints.
 * Every instance nudges the streams it holds for workers that can claim them.
 */
export const WORKER_STREAM_JOBS_CHANNEL = 'worker:stream:jobs';

/**
 * Sorted set per worker (`<prefix><workerId>`, score ms) of its recent
 * cancels. A cancel published while no instance holds the worker's stream
 * (reconnecting worker, restarting core-api) reaches nobody; the stream that
 * opens next gets these replayed, so the container still stops. A member is
 * the JSON `{ jobId, gen, reason }` (see `CancelReplayEntry`). Only the jobs
 * still cancelled on that worker, at the same run, are replayed: a re-run
 * keeps the job id. A worker that honours run generations also gets the
 * cancels of superseded runs (`replaySupersededCancels`).
 */
export const WORKER_STREAM_CANCEL_REPLAY_PREFIX = 'worker:stream:cancels:';
/** Covers a reconnect or a core-api restart; older cancels are dropped. */
export const CANCEL_REPLAY_TTL_MS = 5 * 60_000;
/** Newest cancels kept per worker, so a reconnect replays a bounded burst. */
export const CANCEL_REPLAY_MAX = 200;

/** Who a stream belongs to — enough to decide whether a jobs hint concerns it. */
export interface WorkerStreamOwner {
  workspaceId?: string | null;
  scope?: WorkerScope;
}

interface WorkerStream {
  subject: Subject<Record<string, unknown>>;
  owner: WorkerStreamOwner;
}

const cancelReplayKey = (workerId: string): string =>
  `${WORKER_STREAM_CANCEL_REPLAY_PREFIX}${workerId}`;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'unknown error';

export interface WorkerStreamCancelEvent {
  workerId: string;
  jobId: string;
  reason: string;
  cancelledBy?: string;
  /**
   * `jobs.retryCount` read under the cancel's lock: the run the cancel stops.
   * A re-run bumps it, so the worker leaves a later run of the job alone.
   */
  runGeneration?: number;
}

interface CancelReplayEntry {
  jobId: string;
  gen?: number;
  reason?: string;
}

// Fixed key order, so the same cancel twice is one member.
const encodeReplayEntry = ({ jobId, runGeneration, reason }: WorkerStreamCancelEvent): string =>
  JSON.stringify({ jobId, gen: runGeneration, reason });

// `jobs.id` is a uuid column: one id that is not a UUID fails the whole
// replay read (22P02), so such a member is dropped here.
const decodeReplayEntry = (member: string): CancelReplayEntry | null => {
  try {
    const entry = JSON.parse(member) as CancelReplayEntry | null;
    return typeof entry?.jobId === 'string' && isUUID(entry.jobId)
      ? entry
      : null;
  } catch {
    return null;
  }
};

/**
 * Tracks the live worker↔core bidirectional streams on THIS instance and
 * routes cancellation events to the right one.
 *
 * Core-api can run with several instances behind a load balancer, so the
 * instance handling the cancel HTTP request is usually NOT the one holding the
 * worker's stream. Cancellations are therefore published to Redis and every
 * instance applies the ones for workers it actually streams; the rest drop
 * them. This is deliberately "broadcast, holder acts" so a stale instance id can
 * never route a cancel into the void.
 */
@Injectable()
export class WorkerStreamRegistry implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerStreamRegistry.name);
  private readonly outbound = new Map<string, WorkerStream>();

  constructor(
    private readonly redis: RedisService,
    @InjectRepository(Job) private readonly jobs: Repository<Job>,
  ) {}

  async onModuleInit(): Promise<void> {
    // RedisService fans every message to every callback, so each handler must
    // keep to its own channel.
    await this.redis.subscribe(WORKER_STREAM_CANCEL_CHANNEL, (channel, message) => {
      if (channel === WORKER_STREAM_CANCEL_CHANNEL) {
        this.handleCancelMessage(message);
      }
    });
    await this.redis.subscribe(WORKER_STREAM_JOBS_CHANNEL, (channel, message) => {
      if (channel === WORKER_STREAM_JOBS_CHANNEL) {
        this.handleJobsMessage(message);
      }
    });
  }

  onModuleDestroy(): void {
    for (const { subject } of this.outbound.values()) {
      subject.complete();
    }
    this.outbound.clear();
    for (const channel of [
      WORKER_STREAM_CANCEL_CHANNEL,
      WORKER_STREAM_JOBS_CHANNEL,
    ]) {
      void this.redis.unsubscribe(channel).catch(() => undefined);
    }
  }

  register(
    workerId: string,
    subject: Subject<Record<string, unknown>>,
    owner: WorkerStreamOwner = {},
  ): void {
    const existing = this.outbound.get(workerId)?.subject;
    if (existing && existing !== subject) {
      // A reconnect replaced the previous stream: close the stale one so the
      // worker stops writing into a half-dead stream.
      this.logger.warn(
        `[worker-stream] replacing an existing stream for worker ${workerId}`,
      );
      existing.complete();
    }
    this.outbound.set(workerId, { subject, owner });
    void this.replayCancels(workerId, subject);
  }

  unregister(
    workerId: string,
    subject: Subject<Record<string, unknown>>,
  ): void {
    if (this.outbound.get(workerId)?.subject === subject) {
      this.outbound.delete(workerId);
    }
  }

  /**
   * For a stream whose worker applies a cancel only to the run it names or an
   * earlier one (`RegisterRequest.run_generation`): also replay the cancels of
   * runs their job has since been re-run past, whose container may still be
   * running. `register` cannot do it: the worker declares this in a frame that
   * may arrive later, and an older worker would kill the re-run.
   */
  replaySupersededCancels(
    workerId: string,
    subject: Subject<Record<string, unknown>>,
  ): void {
    if (this.outbound.get(workerId)?.subject !== subject) return;
    void this.replayCancels(workerId, subject, true);
  }

  /**
   * Fan a cancel out to all instances. Publish failures are surfaced to the
   * caller (job cancellation still succeeds in the DB; the worker simply keeps
   * running until its own timeout if the event cannot be routed).
   *
   * The cancel is remembered for replay BEFORE it is published: a stream that
   * registers meanwhile is either in `outbound` when the event arrives, or
   * reads the remembered entry, since `register` sets `outbound` before it
   * reads.
   */
  async publishCancel(event: WorkerStreamCancelEvent): Promise<void> {
    try {
      await this.rememberCancel(event);
    } catch (error) {
      this.logger.warn(
        `[worker-stream] cannot keep cancel of job ${event.jobId} for replay: ${errorMessage(error)}`,
      );
    }
    await this.redis.publish(
      WORKER_STREAM_CANCEL_CHANNEL,
      JSON.stringify(event),
    );
  }

  private async rememberCancel(event: WorkerStreamCancelEvent): Promise<void> {
    const key = cancelReplayKey(event.workerId);
    const now = Date.now();
    const results = await this.redis.client
      .multi()
      .zadd(key, now, encodeReplayEntry(event))
      .zremrangebyscore(key, '-inf', now - CANCEL_REPLAY_TTL_MS)
      .zremrangebyrank(key, 0, -(CANCEL_REPLAY_MAX + 1))
      .pexpire(key, CANCEL_REPLAY_TTL_MS)
      .exec();
    const failure = results?.find(([error]) => error)?.[0];
    if (failure) {
      throw failure;
    }
  }

  /**
   * `superseded` picks the entries whose job has moved to a later run, whatever
   * its status or worker now; otherwise those still cancelled on this worker at
   * the cancelled run. The two never overlap.
   */
  private async replayCancels(
    workerId: string,
    subject: Subject<Record<string, unknown>>,
    superseded = false,
  ): Promise<void> {
    let frames: Record<string, unknown>[];
    try {
      const recent = (
        await this.redis.client.zrangebyscore(
          cancelReplayKey(workerId),
          Date.now() - CANCEL_REPLAY_TTL_MS,
          '+inf',
        )
      )
        .map(decodeReplayEntry)
        .filter((entry): entry is CancelReplayEntry => entry !== null);
      const ids = [...new Set(recent.map((entry) => entry.jobId))];
      // A job re-run since its cancel keeps its id: without a run number to
      // tell them apart, only the jobs still cancelled on this worker, at the
      // cancelled run, may be stopped.
      const jobs = ids.length
        ? await this.jobs.find({
            select: { id: true, retryCount: true },
            where: superseded
              ? { id: In(ids) }
              : { id: In(ids), status: JobStatus.CANCELLED, workerId },
          })
        : [];
      const runs = new Map(jobs.map((job) => [job.id, job.retryCount]));
      frames = recent
        .filter(({ jobId, gen }) => {
          if (!runs.has(jobId)) return false;
          const run = runs.get(jobId)!;
          if (superseded) return gen !== undefined && run > gen;
          return gen === undefined || run === gen;
        })
        .map(({ jobId, gen, reason }) => ({
          cancel: {
            jobId,
            reason: reason || 'cancelled',
            ...(gen !== undefined && { runGeneration: gen }),
          },
        }));
    } catch (error) {
      this.logger.warn(
        `[worker-stream] cannot replay cancels to worker ${workerId}: ${errorMessage(error)}`,
      );
      return;
    }
    for (const frame of frames) {
      // A newer stream replaced this one: it replays for itself.
      if (this.outbound.get(workerId)?.subject !== subject) {
        return;
      }
      try {
        subject.next(frame);
      } catch (error) {
        this.logger.warn(
          `[worker-stream] failed to replay a cancel to worker ${workerId}: ${errorMessage(error)}`,
        );
        return;
      }
    }
  }

  /**
   * Hint every instance that jobs became claimable in a workspace. Best-effort:
   * a lost hint only means workers find the jobs on their next idle poll.
   */
  async publishJobsAvailable(workspaceId: string): Promise<void> {
    await this.redis.publish(WORKER_STREAM_JOBS_CHANNEL, workspaceId);
  }

  private handleJobsMessage(workspaceId: string): void {
    if (!workspaceId) return;
    for (const [workerId, { subject, owner }] of this.outbound) {
      // Cloud workers claim across workspaces; everyone else only their own.
      // Tool/network filters are left to the claim: a false hint is one empty
      // NextBatch, far cheaper than mirroring the claim's eligibility here.
      if (
        owner.scope !== WorkerScope.CLOUD &&
        owner.workspaceId !== workspaceId
      ) {
        continue;
      }
      try {
        subject.next({ jobsAvailable: {} });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        this.logger.warn(
          `[worker-stream] failed to nudge worker ${workerId}: ${message}`,
        );
      }
    }
  }

  private handleCancelMessage(message: string): void {
    let event: WorkerStreamCancelEvent;
    try {
      event = JSON.parse(message) as WorkerStreamCancelEvent;
    } catch {
      this.logger.warn('[worker-stream] discarding malformed cancel event');
      return;
    }
    if (!event?.workerId || !event?.jobId) {
      return;
    }
    const subject = this.outbound.get(event.workerId)?.subject;
    if (!subject) {
      // Another instance holds this worker's stream — nothing to do here.
      return;
    }
    try {
      subject.next({
        cancel: {
          jobId: event.jobId,
          reason: event.reason || 'cancelled',
          cancelledBy: event.cancelledBy,
          runGeneration: event.runGeneration,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      this.logger.error(
        `[worker-stream] failed to deliver cancel for job ${event.jobId}: ${message}`,
      );
    }
  }
}
