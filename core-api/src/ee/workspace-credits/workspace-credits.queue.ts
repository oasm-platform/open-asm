/**
 * The BullMQ queue and worker of the outbox. Built by hand rather than with
 * `BullModule.registerQueue`, so that they exist, and connect to Redis, only
 * once `start` is called in control plane mode.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import {
  WORKSPACE_CREDITS_CONCURRENCY,
  WORKSPACE_CREDITS_JOB,
  WORKSPACE_CREDITS_QUEUE,
} from './workspace-credits.constants';

export interface CreditJobData {
  workspaceId: string;
}

@Injectable()
export class WorkspaceCreditsQueue implements OnModuleDestroy {
  private readonly logger = new Logger(WorkspaceCreditsQueue.name);
  private queue?: Queue<CreditJobData>;
  private worker?: Worker<CreditJobData>;

  get isRunning(): boolean {
    return this.queue !== undefined;
  }

  start(
    redisUrl: string | undefined,
    processor: (job: { data: CreditJobData }) => Promise<void>,
  ): void {
    const connection = { url: redisUrl };
    const onError = (error: Error) => this.logger.error(`Credit queue: ${error.message}`);

    this.queue = new Queue<CreditJobData>(WORKSPACE_CREDITS_QUEUE, { connection });
    this.queue.on('error', onError);
    this.worker = new Worker<CreditJobData>(WORKSPACE_CREDITS_QUEUE, processor, {
      connection,
      concurrency: WORKSPACE_CREDITS_CONCURRENCY,
    });
    this.worker.on('error', onError);
    this.worker.on('failed', (job, error) => {
      const message = `Posting credits of workspace ${job?.data.workspaceId} failed: ${error.message}`;
      // A held lock fails an attempt by design; only giving up is worth a warning
      if (job && job.attemptsMade < (job.opts.attempts ?? 1)) this.logger.debug(message);
      else this.logger.warn(message);
    });
  }

  /**
   * One job per workspace. One published while that job runs is kept and added
   * after it, so a request committed meanwhile is not missed. A failure is
   * only logged: the cron publishes again.
   */
  publish(workspaceId: string): void {
    this.queue
      ?.add(
        WORKSPACE_CREDITS_JOB,
        { workspaceId },
        {
          attempts: 8,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: true,
          removeOnFail: true,
          deduplication: { id: workspaceId, keepLastIfActive: true },
        },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not queue the credits of workspace ${workspaceId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }

  /** Before the database closes: a running job finishes first. */
  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
    this.worker = undefined;
    this.queue = undefined;
  }
}
