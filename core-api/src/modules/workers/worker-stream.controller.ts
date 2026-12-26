import { Metadata } from '@grpc/grpc-js';
import { Controller, Inject, Logger } from '@nestjs/common';
import { GrpcStreamMethod, RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { Observable, Subject } from 'rxjs';
import { Repository } from 'typeorm';
import { WORKER_TOKEN_HEADER } from '@/common/constants/app.constants';
import { WorkerInstance } from './entities/worker.entity';
import {
  CANCEL_REPLAY_MAX,
  WorkerStreamRegistry,
} from './worker-stream-registry.service';

/** Liveness cadence advertised to the worker; mirrors the legacy Alive RPC. */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Frames held for a subscriber that has not come yet: room for the handshake
 * and a full cancel replay. A call cancelled before NestJS subscribes would
 * otherwise collect every later frame.
 */
export const MAX_EARLY_FRAMES = CANCEL_REPLAY_MAX + 16;

/** A worker → core frame: exactly one of these oneof fields is set. */
interface InboundFrame {
  register?: { runGeneration?: boolean };
  heartbeat?: unknown;
}

/**
 * Bidirectional `WorkersService.Connect`.
 *
 * The worker opens one long-lived stream and the two sides exchange:
 *   worker → core: register (handshake), heartbeat
 *   core → worker: register response, heartbeat ack, cancel, jobs available
 *
 * Stage 1 only adds the push channel (cancel). Job results, telemetry and job
 * pull deliberately keep their existing RPCs.
 *
 * NestJS hands the request stream to the handler as an Observable that buffers
 * until the handler returns, so the subscription must be created SYNCHRONOUSLY
 * — the token lookup below is async and any frame that arrived meanwhile is
 * queued and replayed once authentication resolves. Subscribing later would
 * silently drop the register frame.
 */
@Controller()
export class WorkerStreamController {
  private readonly logger = new Logger(WorkerStreamController.name);

  constructor(
    @Inject(WorkerStreamRegistry)
    private readonly registry: WorkerStreamRegistry,
    @InjectRepository(WorkerInstance)
    private readonly workers: Repository<WorkerInstance>,
  ) {}

  @GrpcStreamMethod('WorkersService', 'Connect')
  connect(
    frames$: Observable<InboundFrame>,
    metadata: Metadata,
  ): Observable<Record<string, unknown>> {
    // NestJS may subscribe to the returned observable after frames are
    // produced (the register response, a cancel replay). A plain Subject
    // would drop them, and the worker would never learn whether the stream
    // was accepted. `early` holds them, up to MAX_EARLY_FRAMES, until the
    // first subscriber takes them; after that frames pass straight through. A
    // ReplaySubject would keep every frame for the stream's whole life.
    // The Subject itself replays an error or completion to a late subscriber.
    const outbound$ = new Subject<Record<string, unknown>>();
    let early: Record<string, unknown>[] | null = [];
    let earlyOverflow = false;
    const collector = outbound$.subscribe({
      next: (message) => {
        if (!early) return;
        if (early.length < MAX_EARLY_FRAMES) {
          early.push(message);
        } else if (!earlyOverflow) {
          earlyOverflow = true;
          this.logger.warn(
            `[worker-stream] no subscriber yet for worker ${workerId ?? 'unknown'}; dropping frames past ${MAX_EARLY_FRAMES}`,
          );
        }
      },
      error: () => undefined,
    });
    const queued: InboundFrame[] = [];
    let authenticated = false;
    let closed = false;
    // The inbound stream can complete before the async token lookup settles
    // (a peer that registers and immediately disconnects). Finalizing on that
    // early `complete` would close the outbound before the auth result — and
    // therefore before the register response or the auth error — is ever
    // emitted, and nothing could deliver them after that.
    let inboundClosed = false;
    let workerId: string | null = null;

    const emit = (message: Record<string, unknown>): void => {
      if (!closed) {
        outbound$.next(message);
      }
    };

    const finalize = (): void => {
      closed = true;
      if (workerId) {
        this.registry.unregister(workerId, outbound$);
        this.logger.log(`[worker-stream] stream closed for worker ${workerId}`);
      }
      outbound$.complete();
    };

    const handleFrame = (frame: InboundFrame | undefined): void => {
      if (!frame) return;
      if (frame.register) {
        if (frame.register.runGeneration && workerId) {
          this.registry.replaySupersededCancels(workerId, outbound$);
        }
        emit({
          registerResp: {
            workerId: workerId ?? '',
            accepted: true,
            heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
          },
        });
      } else if (frame.heartbeat) {
        emit({
          heartbeatAck: {
            workerId: workerId ?? '',
            serverTimeMs: Date.now(),
          },
        });
      }
    };

    void (async () => {
      try {
        const token = metadata?.get(WORKER_TOKEN_HEADER)?.[0] as
          | string
          | undefined;
        // The worker joins over the legacy Join RPC first, so by the time this
        // stream opens it already holds a persisted token. Re-validating it here
        // is what makes an unauthenticated peer unable to subscribe at all.
        const worker = token
          ? await this.workers.findOne({ where: { token } })
          : null;
        if (!worker) {
          closed = true;
          outbound$.error(new RpcException('Invalid worker token'));
          return;
        }
        if (closed) return;
        workerId = worker.id;
        authenticated = true;
        this.registry.register(workerId, outbound$, {
          workspaceId: worker.workspaceId,
          scope: worker.scope,
        });
        this.logger.log(
          `[worker-stream] stream opened for worker ${workerId}`,
        );
        while (queued.length > 0) {
          handleFrame(queued.shift());
        }
        if (inboundClosed) {
          finalize();
        }
      } catch (error) {
        closed = true;
        outbound$.error(
          error instanceof Error ? error : new Error('stream auth failed'),
        );
      }
    })();

    frames$.subscribe({
      next: (frame) => {
        if (authenticated) {
          handleFrame(frame);
        } else {
          queued.push(frame);
        }
      },
      error: (error: Error) => {
        closed = true;
        if (workerId) {
          this.registry.unregister(workerId, outbound$);
        }
        outbound$.error(error);
      },
      complete: () => {
        inboundClosed = true;
        if (authenticated) {
          finalize();
        }
      },
    });

    return new Observable<Record<string, unknown>>((subscriber) => {
      if (early) {
        const frames = early;
        early = null;
        collector.unsubscribe();
        frames.forEach((frame) => subscriber.next(frame));
      }
      return outbound$.subscribe(subscriber);
    });
  }
}
