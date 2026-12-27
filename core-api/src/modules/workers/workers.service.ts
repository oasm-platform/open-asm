import {
  LAST_SEEN_WRITE_INTERVAL_MS,
  USER_EVENT_CHANNEL_PREFIX,
  WORKER_TIMEOUT,
} from '@/common/constants/app.constants';
import type { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { GetManyBaseResponseDto } from '@/common/dtos/get-many-base.dto';
import {
  AuditOutcome,
  JobStatus,
  WorkerScope,
  WorkerType,
} from '@/common/enums/enum';
import { isPublicIp, unmapIpv4 } from '@/common/utils/ip-range.util';
import { GrpcWorkerContext } from '@/common/guards/grpc-worker-context.service';
import { GeoIpService } from '@/services/geo-ip/geo-ip.service';
import { RedisService } from '@/services/redis/redis.service';
import { generateToken } from '@/common/utils/gen-token.util';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { randomUUID } from 'crypto';
import {
  IsNull,
  LessThan,
  MoreThan,
  Not,
  Raw,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import {
  type CatalogEvent,
  EVENT_CATALOG,
} from '../event-bridge/contracts/event-catalog';
import type { EventEnvelopeData } from '../event-bridge/contracts/event-envelope';
import { EventBridgeService } from '../event-bridge/publishing/event-bridge.service';
import { InternalNetwork } from '../internal-networks/entities/internal-network.entity';
import { NetworkInterface } from '../internal-networks/entities/network-interface.entity';
import { isValidEncryptionPublicKey } from '../jobs-registry/job-secret-sealer';
import { Job } from '../jobs-registry/entities/job.entity';
import { ToolsService } from '../tools/tools.service';
import { Workspace } from '../workspaces/entities/workspace.entity';
import {
  JOB_MAX_RETRIES,
  MAX_RUNNING_JOBS_PER_WORKER,
} from '@/common/constants/app.constants';
import { AliveStreamManager } from './alive-stream-manager.service';
import {
  type GlobalJoinKeyRecord,
  WorkerJoinKeyService,
} from './worker-join-key.service';
import { WorkerTelemetryService } from './worker-telemetry.service';
import {
  GetManyWorkersDto,
  GetWorkerResponseDto,
  WorkerAliveDto,
  WorkerJoinDto,
  WorkerListItemDto,
  WorkerLocationDto,
  WorkerToolDto,
  WorkerToolJobDto,
} from './dto/workers.dto';
import { WorkerInstance } from './entities/worker.entity';
import { NotFoundError, UnauthenticatedError } from '@/common/errors/domain.errors';

/** Longest worker name stored; a worker reports it, so it is untrusted input. */
export const WORKER_NAME_MAX_LENGTH = 128;

/** The reported name trimmed and capped, or undefined when it is blank. */
function normalizeWorkerName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  return trimmed ? trimmed.slice(0, WORKER_NAME_MAX_LENGTH) : undefined;
}

/**
 * Most running job ids a rejoin takes from a worker. Far above any real
 * concurrency; it only bounds what an untrusted list can make us process.
 */
export const MAX_REPORTED_RUNNING_JOBS = 10_000;

// Proxy eligibility counts workers seen within this window
const UPSTREAM_ELIGIBLE_SEEN_MS = 5 * 60_000;

/** The reported running job ids that are UUIDs, deduplicated and capped. */
function sanitizeRunningJobIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const valid = new Set<string>();
  for (const id of ids) {
    if (valid.size >= MAX_REPORTED_RUNNING_JOBS) break;
    if (typeof id === 'string' && isUUID(id)) valid.add(id);
  }
  return [...valid];
}

/**
 * The list filters plus the workspace the request runs in. The workspace
 * comes from the request header via the controller, never from the client's
 * query.
 */
type WorkerQuery = GetManyWorkersDto & { workspaceId?: string };

/** What a gRPC Join reports the build can do (JoinRequest flags 7–10). */
type WorkerJoinCapabilities = Pick<
  WorkerInstance,
  'upstreamProxyCapable' | 'structuredConnectorData' | 'singleDataFromFindings' | 'obscuraBrowser'
>;

@Injectable()
export class WorkersService {
  private logger = new Logger('WorkersService');
  constructor(
    @InjectRepository(WorkerInstance)
    public readonly repo: Repository<WorkerInstance>,



    @InjectRepository(InternalNetwork)
    private internalNetworkRepo: Repository<InternalNetwork>,

    @InjectRepository(NetworkInterface)
    private networkInterfaceRepo: Repository<NetworkInterface>,

    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,

    private readonly workerJoinKeyService: WorkerJoinKeyService,

    private configService: ConfigService,

    private toolsService: ToolsService,

    private redisService: RedisService,

    private aliveStreamManager: AliveStreamManager,

    private readonly workerTelemetryService: WorkerTelemetryService,

    private readonly connectorRegistry: ConnectorRegistryService,

    private readonly eventBridge: EventBridgeService,

    private readonly geoIpService: GeoIpService,

    private readonly grpcWorkerContext: GrpcWorkerContext,
  ) {}

  /**
   * Handles a worker's "alive" signal, which is sent
   * whenever a worker boots up or restarts.
   *
   * @param req The express request.
   * @param res The express response.
   * @param workerId The worker's unique identifier.
   */
  public async alive(dto: WorkerAliveDto) {
    const worker = await this.repo.findOne({
      where: { token: dto.token },
    });

    if (!worker) {
      throw new UnauthenticatedError('Invalid token');
    }

    // Every connected worker heartbeats every 10 s; the sweep only needs the
    // timestamp under WORKER_TIMEOUT, so most heartbeats write nothing.
    const now = Date.now();
    if (now - worker.lastSeenAt.getTime() >= LAST_SEEN_WRITE_INTERVAL_MS) {
      worker.lastSeenAt = new Date(now);
      await this.repo.update({ id: worker.id }, { lastSeenAt: worker.lastSeenAt });
    }

    return worker;
  }

  /**
   * Releases jobs held by workers offline for at least 60 seconds. Every
   * registration, workspace or global, survives an outage so its persisted
   * token can resume it.
   *
   * - Worker has active gRPC stream → SKIP (connected)
   * - Worker has no stream BUT lastSeenAt not expired → SKIP (grace period)
   * - Worker has no stream AND lastSeenAt expired → release its jobs
   */
  @Interval(WORKER_TIMEOUT)
  async autoCleanupWorkersAndJobs() {
    const staleSince = LessThan(new Date(Date.now() - WORKER_TIMEOUT));
    // A retained worker is revisited only while it still holds a running
    // job, so the sweep does not touch every offline identity on every tick.
    // The EXISTS runs on IDX_jobs_workerId_status. CAST, not
    // `::text`: TypeORM quotes the column alias only when a space or `)`
    // follows it.
    const staleWorkers = await this.repo.find({
      where: {
        lastSeenAt: staleSince,
        id: Raw(
          (id) =>
            `EXISTS (SELECT 1 FROM jobs j WHERE j."workerId" = CAST(${id} AS text) AND j.status = :runningJobStatus)`,
          { runningJobStatus: JobStatus.IN_PROGRESS },
        ),
      },
    });

    for (const worker of staleWorkers) {
      if (this.aliveStreamManager.isActive(worker.id)) {
        this.logger.debug(
          `[autoCleanup] Worker ${worker.id} has active stream, skipping deletion`,
        );
        continue;
      }

      this.logger.log(
        `[autoCleanup] Worker ${worker.id} has no active stream and lastSeenAt expired, releasing jobs`,
      );
      await this.workerLeave(worker);
    }

    // Update both in_progress jobs with missing workers and failed jobs
    await this.resetStuckAndFailedJobs();
  }

  /**
   * Releases a timed-out worker's jobs. The registration itself is kept, of
   * every scope: a join key is single-use, so deleting the worker here would
   * revoke the token it resumes with and make a routine restart need a new
   * key. Rows go only through `removeWorker` / `removeGlobalWorker`, or with
   * their workspace or internal network.
   *
   * @param worker - The timed-out worker.
   */
  private async workerLeave(worker: WorkerInstance) {
    await this.releaseWorkerJobs(worker.id);
  }

  /**
   * Removes a workspace worker on a user's request: releases its running jobs
   * and deletes the row, which revokes its token. The sweep keeps offline
   * workspace workers, so this is the only way to revoke one. Token checks
   * cached by `GrpcWorkerTokenGuard` see it gone within `WORKER_TOKEN_CACHE_MS`.
   *
   * @throws NotFoundError when the workspace has no such workspace-scoped
   *         worker (never 403, so existence is not leaked across workspaces).
   */
  public async removeWorker(
    workerId: string,
    workspaceId: string,
  ): Promise<DefaultMessageResponseDto> {
    const worker = await this.repo.findOne({
      where: { id: workerId, workspaceId, scope: WorkerScope.WORKSPACE },
    });
    if (!worker) {
      throw new NotFoundError('Worker not found');
    }

    await this.releaseWorkerJobs(worker.id);
    await this.repo.delete(worker.id);
    return { message: 'Worker removed' };
  }

  /**
   * Removes a global worker on an admin's request: releases its running jobs
   * and deletes the row, which revokes its token. Covers every cloud-scoped
   * row (global and legacy PROVIDER workers); the sweep keeps them offline,
   * so this is how they go away.
   *
   * @throws NotFoundError when no cloud-scoped worker has this id, so a
   *         workspace worker's id answers like an unknown one.
   */
  public async removeGlobalWorker(
    workerId: string,
  ): Promise<DefaultMessageResponseDto> {
    const worker = await this.repo.findOne({
      where: { id: workerId, scope: WorkerScope.CLOUD },
    });
    if (!worker) {
      throw new NotFoundError('Worker not found');
    }

    await this.releaseWorkerJobs(worker.id);
    await this.repo.delete(worker.id);
    return { message: 'Worker removed' };
  }

  /**
   * Handles a dropped gRPC alive stream: announces the disconnect. The jobs
   * stay with the worker: a stream drops on a core-api restart or a network
   * blip while the worker keeps running them, and releasing them then had
   * another worker run them again. A worker that comes back rejoins and
   * reports what it still runs; one that does not is timed out by
   * {@link autoCleanupWorkersAndJobs}, which frees its jobs.
   */
  public async workerDisconnected(workerId: string) {
    const worker = await this.repo.findOne({ where: { id: workerId } });
    await this.publishWorkerEvent(EVENT_CATALOG.worker.disconnected, worker);
  }

  /**
   * Announces a worker lifecycle change to its workspace. Cloud workers have
   * no workspace and the bus carries no global events, so they are skipped.
   *
   * `joinKeyId` is the public id of the join key a new worker used; the live
   * event stream forwards it so the console dialog that issued the key can
   * tell its own worker from one joined with someone else's key.
   */
  private async publishWorkerEvent(
    event: CatalogEvent,
    worker: Pick<WorkerInstance, 'id' | 'workspaceId'> | null,
    extra?: { joinKeyId?: string },
  ): Promise<void> {
    if (!worker?.workspaceId) return;
    await this.eventBridge.publishSafely(
      event,
      {
        workspaceId: worker.workspaceId,
        outcome: AuditOutcome.Success,
        resourceType: 'worker',
        resourceId: worker.id,
        ...(extra?.joinKeyId && {
          metadata: { joinKeyId: extra.joinKeyId },
        }),
      } satisfies EventEnvelopeData,
      { subject: `workspace:${worker.workspaceId}/worker:${worker.id}` },
    );
  }

  /**
   * Tells the admin who issued a global join key that a worker used it. A
   * global worker has no workspace, so the event cannot travel on the bus;
   * it goes to the admin's own connections over `events:user:<userId>`,
   * with ids only. A failed push never fails the join: the dialog just
   * misses the live update.
   */
  private async notifyJoinKeyCreator(
    event: CatalogEvent,
    workerId: string,
    joinKey: GlobalJoinKeyRecord,
  ): Promise<void> {
    try {
      await this.redisService.publish(
        USER_EVENT_CHANNEL_PREFIX + joinKey.createdBy,
        JSON.stringify({
          id: randomUUID(),
          type: event.name,
          time: new Date().toISOString(),
          resourceType: 'worker',
          resourceId: workerId,
          joinKeyId: joinKey.id,
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Failed to notify admin ${joinKey.createdBy} of worker ${workerId} joining with join key ${joinKey.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Releases all IN_PROGRESS jobs held by a worker back to PENDING.
   * Does NOT delete the worker — used on stream disconnect so other
   * workers can pick up the freed jobs immediately.
   */
  public async releaseWorkerJobs(workerId: string) {
    await this.jobRepository
      .createQueryBuilder('jobs')
      .update()
      .set({ status: JobStatus.PENDING, workerId: undefined })
      .where('jobs."workerId" = :id', { id: workerId })
      .andWhere('jobs.status = :status', { status: JobStatus.IN_PROGRESS })
      .execute();
  }

  /**
   * Maps gRPC WorkerRunMode enum (numeric or string) to a stored string value.
   * Numeric: 0→null (UNKNOWN), 1→'cli', 2→'node'.
   * String: 'cli'→'cli', 'node'→'node', anything else→null.
   * This is intentionally defensive — accepts both the proto numeric enum
   * and plain strings for forward compatibility.
   */
  private mapRunMode(mode?: number | string): string | null {
    if (mode === undefined || mode === null) return null;
    if (typeof mode === 'number') {
      if (mode === 1) return 'cli';
      if (mode === 2) return 'node';
      return null; // 0 or any other value → null (UNKNOWN)
    }
    // gRPC loader uses enums:String → proto enum arrives as name string
    const lower = String(mode).toLowerCase();
    if (lower === 'cli') return 'cli';
    if (lower === 'node') return 'node';
    if (lower === 'worker_run_mode_cli') return 'cli';
    if (lower === 'worker_run_mode_node') return 'node';
    return null;
  }

  /**
   * The worker's upstream routing fields read from the database, never from a
   * cache: dispatch decides on them, and a downgraded worker that just
   * rejoined must not be trusted on its cached entity. Null when it is gone.
   */
  public findUpstreamRouting(
    workerId: string,
  ): Promise<Pick<
    WorkerInstance,
    'id' | 'type' | 'upstreamProxyCapable' | 'encryptionPublicKey'
  > | null> {
    return this.repo.findOne({
      where: { id: workerId },
      select: ['id', 'type', 'upstreamProxyCapable', 'encryptionPublicKey'],
    });
  }

  /**
   * Workers that could carry a scan of this workspace through its upstream
   * proxies: they say they can apply them, hold a key to receive the sealed
   * credentials, and were seen recently. PROVIDER workers run elsewhere.
   */
  public async countUpstreamEligible(workspaceId: string): Promise<number> {
    const common = {
      type: Not(WorkerType.PROVIDER),
      upstreamProxyCapable: true,
      encryptionPublicKey: Not(IsNull()),
      lastSeenAt: MoreThan(new Date(Date.now() - UPSTREAM_ELIGIBLE_SEEN_MS)),
    };
    return this.repo.count({
      where: [
        { workspaceId, ...common },
        { scope: WorkerScope.CLOUD, ...common },
      ],
    });
  }

  /** Whether the worker said on its last Join that it runs agent browser calls. */
  public supportsObscuraBrowser(workerId: string): Promise<boolean> {
    return this.repo.exists({ where: { id: workerId, obscuraBrowser: true } });
  }

  /**
   * Agents may use the workspace-scoped workers of their own workspace and
   * any global worker (cloud + built-in) with agent mode on — set only while
   * it sandboxes agent commands. Cloud PROVIDER workers are never global.
   */
  public async isAgentWorkerForWorkspace(
    workerId: string,
    workspaceId: string,
  ): Promise<boolean> {
    return this.repo.exists({
      where: [
        { id: workerId, workspaceId, scope: WorkerScope.WORKSPACE },
        {
          id: workerId,
          scope: WorkerScope.CLOUD,
          type: WorkerType.BUILT_IN,
          enabledAgentMode: true,
        },
      ],
    });
  }

  /**
   * Retrieves a paginated list of workers.
   *
   * @param query - The query parameters for filtering and pagination,
   *                including page, limit, sortOrder, and sortBy.
   * @returns A promise that resolves to a paginated list of workers
   *          along with total count and pagination information.
   */
  public async getWorkers(
    query: WorkerQuery,
    options?: {
      /**
       * Only the workers agents of this workspace may use: its own
       * workspace-scoped ones and the global (cloud + built-in) ones.
       * Server-side only, so it is not part of the query DTO.
       */
      agentWorkspaceId?: string;
    },
  ): Promise<GetManyBaseResponseDto<WorkerInstance>> {
    const { page, limit, sortOrder } = query;
    let { sortBy } = query;
    if (!sortBy) {
      sortBy = '"createdAt"';
    }

    const queryBuilder = this.repo
      .createQueryBuilder('w')
      .select('w')
      .addSelect(
        `(SELECT COUNT(j.id) FROM jobs j WHERE j."workerId"::uuid = w.id::uuid and j.status = '${JobStatus.IN_PROGRESS}')`,
        'currentJobsCount',
      )
      .leftJoinAndSelect('w.tool', 't')
      .where('1=1');
    this.applyWorkerFilters(queryBuilder, query, options);

    const [workers, total] = await queryBuilder
      .orderBy(`w.${sortBy.replace(/[^a-zA-Z0-9_]/g, '')}`, sortOrder)
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    // Only tool counts are returned to clients (the full Tool[] payload was
    // removed from GET /workers). Hoisted above the per-worker map: one query
    // for built-in tools and one manifest read total, shared by every worker in
    // the page (findings #3).
    const [builtInTools, connectorList] = await Promise.all([
      this.toolsService.getBuiltInTools(),
      Promise.resolve(this.connectorRegistry.getAllConnectors()),
    ]);

    const builtInToolsCount = builtInTools.data.length;

    const workersWithJobCount = await Promise.all(
      workers.map(async (worker) => {
        const count = await this.jobRepository.count({
          where: {
            workerId: worker.id,
            status: JobStatus.IN_PROGRESS,
          },
        });

        // Only node-mode workers run Docker connectors; CLI/legacy workers may
        // not have Docker installed, so they count built-in tools only.
        const toolsCount =
          worker.runMode === 'node'
            ? builtInToolsCount + connectorList.length
            : builtInToolsCount;

        return {
          ...worker,
          currentJobsCount: count,
          toolsCount,
          isOnline: this.aliveStreamManager.isActive(worker.id),
        };
      }),
    );

    return getManyResponse<WorkerInstance>({
      query,
      data: workersWithJobCount,
      total,
      ignoreFields: ['token', 'tool'],
    });
  }

  /**
   * The page behind `GET /workers`: same filters as {@link getWorkers}, but
   * only the columns the list card shows — no tool join, no tool counts — and
   * the active jobs of the whole page counted in one grouped query.
   */
  public async getWorkerList(
    query: WorkerQuery,
  ): Promise<GetManyBaseResponseDto<WorkerListItemDto>> {
    const { page, limit, sortOrder } = query;
    const sortBy = (query.sortBy || 'createdAt').replace(/[^a-zA-Z0-9_]/g, '');

    const queryBuilder = this.repo
      .createQueryBuilder('w')
      .select([
        'w.id',
        'w.name',
        'w.os',
        'w.lastSeenAt',
        'w.createdAt',
        'w.internalNetworkId',
      ])
      .where('1=1');
    this.applyWorkerFilters(queryBuilder, query);

    const [workers, total] = await queryBuilder
      .orderBy(`w.${sortBy}`, sortOrder)
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const jobCounts = new Map<string, number>();
    if (workers.length > 0) {
      const rows = await this.jobRepository
        .createQueryBuilder('j')
        .select('j.workerId', 'workerId')
        .addSelect('COUNT(*)', 'count')
        .where('j.workerId IN (:...workerIds)', {
          workerIds: workers.map((worker) => worker.id),
        })
        .andWhere('j.status = :status', { status: JobStatus.IN_PROGRESS })
        .groupBy('j.workerId')
        .getRawMany<{ workerId: string; count: string }>();
      for (const row of rows) jobCounts.set(row.workerId, Number(row.count));
    }

    return getManyResponse<WorkerListItemDto>({
      query,
      data: workers.map((worker) => ({
        id: worker.id,
        name: worker.name,
        os: worker.os,
        isOnline: this.aliveStreamManager.isActive(worker.id),
        lastSeenAt: worker.lastSeenAt,
        createdAt: worker.createdAt,
        internalNetworkId: worker.internalNetworkId,
        currentJobsCount: jobCounts.get(worker.id) ?? 0,
      })),
      total,
    });
  }

  /** The `WHERE` of {@link getWorkers} and {@link getWorkerList}. */
  private applyWorkerFilters(
    queryBuilder: SelectQueryBuilder<WorkerInstance>,
    query: WorkerQuery,
    options?: { agentWorkspaceId?: string },
  ): void {
    const { workspaceId, enabledAgentMode, scope, runMode } = query;

    // Add enabledAgentMode filter if provided
    if (enabledAgentMode !== undefined) {
      queryBuilder.andWhere('w."enabledAgentMode" = :enabledAgentMode', {
        enabledAgentMode,
      });
    }

    if (options?.agentWorkspaceId) {
      queryBuilder.andWhere(
        '((w."scope" = :agentWorkspaceScope AND w."workspaceId" = :agentWorkspaceId) OR (w."scope" = :agentCloudScope AND w."type" = :agentGlobalType))',
        {
          agentWorkspaceScope: WorkerScope.WORKSPACE,
          agentWorkspaceId: options.agentWorkspaceId,
          agentCloudScope: WorkerScope.CLOUD,
          agentGlobalType: WorkerType.BUILT_IN,
        },
      );
    }

    // Add explicit scope filter if provided
    if (scope) {
      queryBuilder.andWhere('w."scope" = :scopeFilter', {
        scopeFilter: scope,
      });

      // If filtering by workspace scope, also filter by workspaceId
      if (scope === 'workspace' && workspaceId) {
        queryBuilder.andWhere('w."workspaceId" = :workspaceId', {
          workspaceId,
        });

        // For PROVIDER type workers, ensure they have a corresponding workspace_tool record
        queryBuilder.andWhere(
          `(w.type != '${WorkerType.PROVIDER}' OR EXISTS (
            SELECT 1 FROM workspace_tools wt
            WHERE wt."workspaceId" = :workspaceId
            AND wt."toolId" = w."toolId"
            AND wt."isEnabled" = true
          ))`,
          { workspaceId },
        );
      }
    } else if (workspaceId) {
      // Legacy behavior: no explicit scope filter, but workspaceId provided
      queryBuilder.andWhere(
        '(w."workspaceId" = :workspaceId OR w."scope" = :cloudScope)',
        {
          workspaceId,
          cloudScope: WorkerScope.CLOUD,
        },
      );

      // For PROVIDER type workers, ensure they have a corresponding workspace_tool record
      queryBuilder.andWhere(
        `(w.type != '${WorkerType.PROVIDER}' OR EXISTS (
          SELECT 1 FROM workspace_tools wt
          WHERE wt."workspaceId" = :workspaceId
          AND wt."toolId" = w."toolId"
          AND wt."isEnabled" = true
        ))`,
        { workspaceId },
      );
    } else if (enabledAgentMode === undefined) {
      // If no workspaceId and no enabledAgentMode filter, include only cloud workers
      queryBuilder.andWhere('w."scope" = :cloudScope', {
        cloudScope: WorkerScope.CLOUD,
      });
    }

    // Add runMode filter if provided
    if (runMode) {
      queryBuilder.andWhere('w."runMode" = :runModeFilter', {
        runModeFilter: runMode,
      });
    }
  }

  /**
   * Retrieves a single worker by id, including the individual tools it can run.
   *
   * The tool list mirrors the `toolsCount` rule used by {@link getWorkers}:
   * node-mode workers run built-in tools plus Docker connectors, while
   * cli/legacy workers only run built-in tools. Cloud workers have a null
   * `workspaceId` and run every workspace's jobs, so only callers with
   * `canReadGlobal` (admins) may read them.
   *
   * @param workerId - The worker's unique identifier.
   * @param workspaceId - The caller's workspace, used for scoping.
   * @param canReadGlobal - Whether the caller may read cloud workers.
   * @returns The worker detail, or throws NotFoundException (never 403, so
   *          worker existence is not leaked across workspaces).
   */
  public async getWorkerById(
    workerId: string,
    workspaceId?: string,
    canReadGlobal = false,
  ): Promise<GetWorkerResponseDto> {
    const worker = await this.repo.findOne({
      where: { id: workerId },
      relations: ['workspace', 'tool'],
    });

    if (!worker) {
      throw new NotFoundError('Worker not found');
    }

    const isVisible =
      worker.workspaceId === null
        ? canReadGlobal
        : worker.workspaceId === workspaceId;
    if (!isVisible) {
      throw new NotFoundError('Worker not found');
    }

    const [{ data: builtInTools }, telemetry] = await Promise.all([
      this.toolsService.getBuiltInTools(),
      this.workerTelemetryService.get(worker.id),
    ]);

    const tools: WorkerToolDto[] = builtInTools.map((tool) => ({
      id: tool.id!,
      name: tool.name,
      logoUrl: tool.logoUrl,
      categories: (tool.categories ?? []).map((c) => c.name),
      type: 'builtin',
      // Filled in below from the single running-jobs query.
      currentJobs: [],
    }));

    // Only node-mode workers run Docker connectors. A connector is exposed in
    // the worker detail only when the latest telemetry proves that at least
    // one managed container is using its tool; registry membership alone is
    // not evidence that the worker currently has the tool.
    const containerToolNames = new Set(
      (telemetry?.containers?.items ?? [])
        .map((item) => item.tool?.trim().toLowerCase())
        .filter((tool): tool is string => Boolean(tool)),
    );
    if (worker.runMode === 'node' && containerToolNames.size > 0) {
      tools.push(
        ...this.connectorRegistry
          .getAllConnectors()
          .filter((connector) =>
            containerToolNames.has(connector.slug.trim().toLowerCase()),
          )
          .map((connector) => ({
            // Connectors are addressed by their manifest slug everywhere else
            // (tool config, profiles, jobs), and the manifest display name is not
            // unique. `name` is therefore the slug too, so clients render the
            // identifier users actually write in config.
            id: connector.slug,
            name: connector.slug,
            logoUrl: connector.logo
              ? `/connectors/${connector.slug}.png`
              : undefined,
            type: 'connector' as const,
            currentJobs: [],
          })),
      );
    }

    // A local or private address (a worker next to core-api, or behind the
    // same NAT) says nothing about where the worker is, so it is not shown.
    const publicIp = isPublicIp(worker.ipAddress)
      ? unmapIpv4(worker.ipAddress)
      : undefined;
    const [{ jobsByTool, currentJobsCount }, location] = await Promise.all([
      this.getRunningJobsByTool(worker.id),
      publicIp ? this.locateIp(publicIp) : Promise.resolve(null),
    ]);

    // Never expose `token` — it is a live worker secret.
    return {
      id: worker.id,
      createdAt: worker.createdAt,
      updatedAt: worker.updatedAt,
      lastSeenAt: worker.lastSeenAt,
      name: worker.name,
      os: worker.os,
      ipAddress: publicIp,
      location,
      type: worker.type,
      scope: worker.scope,
      runMode: worker.runMode as 'cli' | 'node' | null,
      enabledAgentMode: worker.enabledAgentMode,
      internalNetworkId: worker.internalNetworkId,
      currentJobsCount,
      toolsCount: tools.length,
      isOnline: this.aliveStreamManager.isActive(worker.id),
      telemetry,
      tool: worker.tool
        ? { id: worker.tool.id!, name: worker.tool.name }
        : null,
      tools: tools.map((tool) => ({
        ...tool,
        currentJobs: jobsByTool.get(tool.name ?? tool.id) ?? [],
      })),
    };
  }

  /**
   * Location of a public IP, or null when the geo-ip database does not know
   * it. A lookup failure is logged and also yields null: the location is an
   * extra on the detail page and must not fail it.
   */
  private async locateIp(ip: string): Promise<WorkerLocationDto | null> {
    try {
      const [geo] = await this.geoIpService.getGeoIp([ip]);
      if (geo?.status !== 'success') return null;
      return {
        country: geo.country || undefined,
        countryCode: geo.countryCode || undefined,
        region: geo.regionName || undefined,
        city: geo.city || undefined,
        latitude: geo.lat,
        longitude: geo.lon,
        timezone: geo.timezone || undefined,
        isp: geo.isp || undefined,
      };
    } catch (error: unknown) {
      this.logger.warn(
        `Worker location lookup failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      return null;
    }
  }

  /** Real-time scan targets of a worker, grouped by tool.
   *
   * The console polls the detail endpoint every few seconds, so this stays one
   * query with a hard cap: an indexed lookup on `IDX_jobs_workerId_status`,
   * three left joins by primary key, and projection straight to raw values —
   * no relation is materialised as an entity. `tool.name` is the connector slug
   * for connector jobs (`Tool.name` is the slug by contract) and the built-in
   * name otherwise, which is exactly the key {@link WorkerToolDto} uses.
   *
   * Deliberately a query builder rather than `repo.find`: `find` with `take`
   * plus relations pages through a `SELECT DISTINCT` wrapper, and TypeORM does
   * not project the `ORDER BY` column into it — the query fails with
   * `column distinctAlias.Job_pickJobAt does not exist`.
   *
   * @returns The per-tool job list plus the worker's total running-job count.
   *          The count can exceed the listed jobs, which are capped at
   *          {@link MAX_RUNNING_JOBS_PER_WORKER}.
   */
  private async getRunningJobsByTool(workerId: string): Promise<{
    jobsByTool: Map<string, WorkerToolJobDto[]>;
    currentJobsCount: number;
  }> {
    const rows = await this.jobRepository
      .createQueryBuilder('job')
      .leftJoin('job.tool', 'tool')
      .leftJoin('job.asset', 'asset')
      .leftJoin('job.assetService', 'service')
      .where('job.workerId = :workerId', { workerId })
      .andWhere('job.status = :status', { status: JobStatus.IN_PROGRESS })
      .select([
        'tool.name AS tool',
        'asset.value AS target',
        'service.value AS service',
      ])
      // Newest pickup first: when a worker runs more jobs than the cap, the
      // ones it just started are the ones worth showing.
      .orderBy('job.pickJobAt', 'DESC')
      .limit(MAX_RUNNING_JOBS_PER_WORKER)
      .getRawMany<{
        tool: string | null;
        target: string | null;
        service: string | null;
      }>();

    const jobsByTool = new Map<string, WorkerToolJobDto[]>();
    for (const row of rows) {
      // A job whose tool relation was dropped has nothing to attach to.
      if (!row.tool) continue;

      const list = jobsByTool.get(row.tool) ?? [];
      list.push({
        // Both are null for jobs that target a whole asset group rather than a
        // concrete value; the console only needs the label it can print.
        target: row.target ?? row.service ?? undefined,
        service: row.service ?? undefined,
      });
      jobsByTool.set(row.tool, list);
    }

    const currentJobsCount = await this.jobRepository.count({
      where: { workerId, status: JobStatus.IN_PROGRESS },
    });

    return { jobsByTool, currentJobsCount };
  }

  /**
   * Images a worker pulls in the background after it joins (gRPC
   * `JoinResponse.preinstalled_images`), so the first job does not wait on the
   * pull. Already rewritten to CONNECTOR_IMAGE_REGISTRY.
   */
  public preinstalledConnectorImages(): string[] {
    return this.connectorRegistry.getPreinstalledImages();
  }

  /**
   * Registers a worker:
   * - A live one-time join key is an explicit request to join its workspace,
   *   so it always wins and is consumed (a key admits exactly one worker). A
   *   token of a worker already in that workspace resumes it; otherwise a new
   *   worker is created and the worker adopts the new token it gets back.
   *   Either way the event carries `joinKeyId` for the dialog that issued it.
   *   A global key does the same for a global worker, and the event goes to
   *   the admin who issued the key.
   * - Without one, a known worker token resumes that worker — the usual
   *   restart, whose join key is long gone.
   * - Else `OASM_CLOUD_APIKEY` creates a cloud worker.
   *
   * @param dto - The data transfer object containing the API key.
   * @returns A promise that resolves to the created worker instance.
   */
  public async join(
    dto: WorkerJoinDto,
    {
      runningJobIds,
    }: {
      /**
       * Jobs the worker still runs (gRPC `JoinRequest.running_job_ids`). On a
       * rejoin they stay IN_PROGRESS; the worker's other IN_PROGRESS jobs go
       * back to PENDING. Untrusted: malformed ids are dropped.
       */
      runningJobIds?: readonly string[];
    } = {},
  ): Promise<WorkerInstance> {
    const { apiKey, token, metadata, ipAddress } = dto;
    const stillRunning = sanitizeRunningJobIds(runningJobIds);
    const runMode = this.mapRunMode(metadata?.mode);
    const name = normalizeWorkerName(metadata?.name);
    const encryptionPublicKey =
      dto.encryptionPublicKey?.length &&
      (await isValidEncryptionPublicKey(dto.encryptionPublicKey))
        ? dto.encryptionPublicKey.toString('base64')
        : undefined;
    // Stored on every create and rejoin, overwriting what the row had.
    const capabilities: WorkerJoinCapabilities = {
      upstreamProxyCapable: dto.upstreamProxy === true,
      structuredConnectorData: dto.structuredConnectorData === true,
      singleDataFromFindings: dto.singleDataFromFindings === true,
      obscuraBrowser: dto.obscuraBrowser === true,
    };

    const existingWorker = token
      ? await this.repo.findOne({ where: { token } })
      : null;
    const cloudApiKey = this.configService.get<string>('OASM_CLOUD_APIKEY');
    const isCloudKey = !!cloudApiKey && cloudApiKey === apiKey;

    // 1. One-time join key
    const joinKey = isCloudKey
      ? null
      : await this.workerJoinKeyService.consume(apiKey);
    if (joinKey?.scope === WorkerScope.CLOUD) {
      // Global = cloud scope + built-in, as `isGlobalWorker` in
      // remote-execute-subscribe.service.ts (importing it here is a cycle).
      if (
        existingWorker?.scope === WorkerScope.CLOUD &&
        existingWorker.type === WorkerType.BUILT_IN
      ) {
        const worker = await this.rejoinWorker(
          existingWorker,
          ipAddress,
          runMode,
          name,
          {
            joinKeyId: joinKey.id,
            encryptionPublicKey,
            ...capabilities,
            stillRunning,
          },
        );
        this.logger.log(
          `Global worker ${worker.id} rejoined with join key ${joinKey.id} issued by ${joinKey.createdBy}`,
        );
        await this.notifyJoinKeyCreator(
          EVENT_CATALOG.worker.rejoined,
          worker.id,
          joinKey,
        );
        return worker;
      }
      const worker = await this.createCloudWorker(
        { ...metadata, name },
        ipAddress,
        runMode,
        encryptionPublicKey,
        capabilities,
      );
      this.logger.log(
        `Global worker ${worker.id} joined with join key ${joinKey.id} issued by ${joinKey.createdBy}`,
      );
      await this.notifyJoinKeyCreator(
        EVENT_CATALOG.worker.joined,
        worker.id,
        joinKey,
      );
      return worker;
    }
    if (joinKey) {
      if (
        existingWorker?.scope === WorkerScope.WORKSPACE &&
        existingWorker.workspaceId === joinKey.workspaceId
      ) {
        return this.rejoinWorker(existingWorker, ipAddress, runMode, name, {
          joinKeyId: joinKey.id,
          encryptionPublicKey,
          ...capabilities,
          stillRunning,
        });
      }
      const worker = await this.createWorkspaceWorker(
        joinKey.workspaceId,
        { ...metadata, name },
        ipAddress,
        runMode,
        encryptionPublicKey,
        capabilities,
      );
      await this.publishWorkerEvent(EVENT_CATALOG.worker.joined, worker, {
        joinKeyId: joinKey.id,
      });
      return worker;
    }

    // 2. Token rejoin
    if (existingWorker) {
      return this.rejoinWorker(existingWorker, ipAddress, runMode, name, {
        encryptionPublicKey,
        ...capabilities,
        stillRunning,
      });
    }

    // 3. Cloud worker
    if (isCloudKey) {
      return this.createCloudWorker(
        { ...metadata, name },
        ipAddress,
        runMode,
        encryptionPublicKey,
        capabilities,
      );
    }

    throw new RpcException('Join key is invalid, expired or already used');
  }

  /**
   * Resumes `existingWorker`: requeues the jobs it no longer runs and
   * refreshes its details.
   */
  private async rejoinWorker(
    existingWorker: WorkerInstance,
    ipAddress: string | undefined,
    runMode: string | null,
    name: string | undefined,
    extra?: {
      joinKeyId?: string;
      encryptionPublicKey?: string;
      stillRunning?: string[];
    } & Partial<WorkerJoinCapabilities>,
  ): Promise<WorkerInstance> {
    await this.fallbackWorkerRejoin(existingWorker.id, extra?.stillRunning ?? []);
    const updates: Record<string, unknown> = {};
    if (ipAddress) {
      updates.ipAddress = ipAddress;
    }
    // Registered once (a worker upgraded in place enrolls here). A different
    // key is never taken: whoever stole the token could swap in their own and
    // read every job's secrets. A worker that lost its key rejoins with a new
    // join key instead.
    const key = extra?.encryptionPublicKey;
    if (key && !existingWorker.encryptionPublicKey) {
      updates.encryptionPublicKey = key;
    } else if (key && key !== existingWorker.encryptionPublicKey) {
      this.logger.warn(
        `worker ${existingWorker.id} rejoined with a different encryption key; keeping the registered one`,
      );
    }
    // Unlike the key, the capability follows what the build reports now: a
    // downgraded worker must stop receiving proxied jobs.
    const upstreamProxyCapable = extra?.upstreamProxyCapable === true;
    if (upstreamProxyCapable !== existingWorker.upstreamProxyCapable) {
      updates.upstreamProxyCapable = upstreamProxyCapable;
    }
    const lostUpstream =
      existingWorker.upstreamProxyCapable === true && !upstreamProxyCapable;
    // Same rule: a downgraded build must stop getting subdomains/http_probe
    // connector jobs, whose results it would send in the old format.
    const structuredConnectorData = extra?.structuredConnectorData === true;
    if (structuredConnectorData !== existingWorker.structuredConnectorData) {
      updates.structuredConnectorData = structuredConnectorData;
    }
    // And screenshot connector jobs, whose image it would drop.
    const singleDataFromFindings = extra?.singleDataFromFindings === true;
    if (singleDataFromFindings !== existingWorker.singleDataFromFindings) {
      updates.singleDataFromFindings = singleDataFromFindings;
    }
    // And agent browser calls, which it has nothing to run on.
    const obscuraBrowser = extra?.obscuraBrowser === true;
    if (obscuraBrowser !== existingWorker.obscuraBrowser) {
      updates.obscuraBrowser = obscuraBrowser;
    }
    // The worker reports WORKER_NAME (or its hostname) on every join, so a
    // renamed worker keeps its identity and only its name changes.
    if (name && name !== existingWorker.name) {
      updates.name = name;
    }
    // Update runMode only if changed
    if (runMode !== existingWorker.runMode) {
      updates.runMode = runMode;
    }
    if (Object.keys(updates).length > 0) {
      await this.repo.update({ id: existingWorker.id }, updates);
    }
    if (lostUpstream) {
      // Dispatch re-reads the capability anyway; this also stops other gRPC
      // calls on this instance from serving the cached capable entity.
      this.grpcWorkerContext.forget(existingWorker.token);
    }
    await this.publishWorkerEvent(
      EVENT_CATALOG.worker.rejoined,
      existingWorker,
      extra?.joinKeyId ? { joinKeyId: extra.joinKeyId } : undefined,
    );
    return this.repo.findOne({
      where: { id: existingWorker.id },
    }) as Promise<WorkerInstance>;
  }

  /**
   * Creates a cloud worker instance.
   * @param metadata - The worker metadata.
   * @param ipAddress - The IP address of the worker.
   * @returns A promise that resolves to the created cloud worker.
   */
  private async createCloudWorker(
    metadata: WorkerJoinDto['metadata'],
    ipAddress: string | undefined,
    runMode: string | null,
    encryptionPublicKey: string | undefined,
    capabilities: WorkerJoinCapabilities,
  ): Promise<WorkerInstance> {
    const workerId = randomUUID();
    const TOKEN_LENGTH = 48;

    const data: Partial<WorkerInstance> = {
      id: workerId,
      token: generateToken(TOKEN_LENGTH),
      type: WorkerType.BUILT_IN,
      scope: WorkerScope.CLOUD,
      name: metadata?.name,
      os: metadata?.os,
      ipAddress,
      runMode: runMode ?? null,
      encryptionPublicKey: encryptionPublicKey ?? null,
      ...capabilities,
    };

    await this.repo.save(data);

    const worker = await this.repo.findOne({
      where: { id: workerId },
    });

    if (!worker) {
      throw new Error('Failed to create cloud worker');
    }

    return worker;
  }

  /**
   * Creates a worker scoped to `workspaceId`, the workspace its join key was
   * issued for.
   * @param workspaceId - The workspace the worker belongs to.
   * @param metadata - The worker metadata.
   * @param ipAddress - The IP address of the worker.
   * @returns A promise that resolves to the created worker.
   */
  private async createWorkspaceWorker(
    workspaceId: string,
    metadata: WorkerJoinDto['metadata'],
    ipAddress: string | undefined,
    runMode: string | null,
    encryptionPublicKey: string | undefined,
    capabilities: WorkerJoinCapabilities,
  ): Promise<WorkerInstance> {
    const workerId = randomUUID();
    const TOKEN_LENGTH = 48;

    const data: Partial<WorkerInstance> = {
      id: workerId,
      token: generateToken(TOKEN_LENGTH),
      type: WorkerType.BUILT_IN,
      scope: WorkerScope.WORKSPACE,
      workspace: { id: workspaceId } as Workspace,
      name: metadata?.name,
      os: metadata?.os,
      ipAddress,
      runMode: runMode ?? null,
      encryptionPublicKey: encryptionPublicKey ?? null,
      ...capabilities,
    };

    await this.repo.save(data);

    const worker = await this.repo.findOne({
      where: { id: workerId },
    });

    if (!worker) {
      throw new Error('Failed to create workspace worker');
    }

    return worker;
  }

  /**
   * Validates a worker token by checking its existence in the database
   * @param token - The worker token to validate
   * @returns True if the token is valid, false otherwise
   */
  public async validateWorkerToken(
    token: string,
  ): Promise<WorkerInstance | null> {
    if (!token) {
      return null;
    }

    try {
      const worker = await this.repo.findOne({
        where: {
          token: token,
        },
      });

      return worker;
    } catch (error) {
      this.logger.error('Error validating worker token', error);
      return null;
    }
  }

  /**
   * Requeues jobs that cannot make progress so an available worker can pick
   * them up:
   *
   * - IN_PROGRESS jobs whose worker row is gone (the worker died mid-run).
   * - FAILED jobs that still have retries left.
   *
   * Two exclusions are load-bearing:
   *
   * - A job with no asset can never be claimed — `getNextJob` INNER JOINs
   *   `assets`. `persistFailedConfigJob` in the jobs registry writes exactly
   *   those rows when an orphaned config profile blocks dispatch. Requeuing
   *   them left the row PENDING forever and pinned its run at "in progress",
   *   because no execution could ever finish it.
   * - A job that has spent its retries is left alone. It used to be matched by
   *   the WHERE and rewritten to the same value on every sweep, which only
   *   produced dead tuples.
   */
  private async resetStuckAndFailedJobs() {
    await this.repo.manager.query(`
      UPDATE jobs j
      SET status = '${JobStatus.PENDING}',
          "workerId" = NULL
      WHERE (
          j.status = '${JobStatus.IN_PROGRESS}'
          AND j."workerId"::uuid NOT IN (
            SELECT id FROM workers
          )
        )
        OR (
          -- isRetriedFailedJob: cancelJob uses it to stop these retries.
          j.status = '${JobStatus.FAILED}'
          AND j."retryCount" < ${JOB_MAX_RETRIES}
          AND j."assetId" IS NOT NULL
        )
    `);
  }

  /**
   * Puts the IN_PROGRESS jobs of a rejoining worker back to PENDING, except
   * those it reports still running: its session (and those jobs) survived the
   * reconnect, and requeuing them had another worker run them again while
   * this one's results were discarded. A worker that reports nothing (older
   * builds send no list) gets every job requeued, as before.
   * @param workerId - The ID of the worker whose jobs should be reset.
   * @param stillRunning - Validated job ids the worker reported.
   */
  private async fallbackWorkerRejoin(workerId: string, stillRunning: string[]) {
    const query = this.jobRepository
      .createQueryBuilder()
      .update()
      .set({ status: JobStatus.PENDING })
      .where('workerId = :workerId', { workerId })
      .andWhere('status = :status', { status: JobStatus.IN_PROGRESS });
    if (stillRunning.length > 0) {
      // One array parameter, however long the list.
      query.andWhere('NOT (id = ANY(:running::uuid[]))', {
        running: stillRunning,
      });
    }
    await query.execute();
  }

  /**
   * Connects a worker to an internal network and inserts network interfaces.
   * Validates that the worker and network belong to the same workspace.
   * @param request - The request containing workerId, networkId, and network interfaces.
   * @returns A success message.
   */
  public async connectInternalNetwork(request: {
    workerId: string;
    networkId: string;
    networkInterfaces: Array<{
      interfaceName: string;
      ipAddress: string;
      cidr: string;
      gatewayIp: string;
      gatewayMac: string;
    }>;
  }): Promise<{ message: string }> {
    const { workerId, networkId, networkInterfaces } = request;

    // Find worker and get its workspace
    const worker = await this.repo.findOne({
      where: { id: workerId },
      relations: ['workspace'],
    });
    if (!worker) {
      throw new RpcException(`Worker not found: ${workerId}`);
    }
    await this.repo.update(workerId, { internalNetwork: { id: networkId } });
    const workerWorkspaceId = worker.workspace.id;

    // Find network and check workspace
    const network = await this.internalNetworkRepo.findOne({
      where: { id: networkId },
    });
    if (!network) {
      throw new RpcException(`Internal network not found: ${networkId}`);
    }
    if (network.workspaceId !== workerWorkspaceId) {
      throw new RpcException(
        `Network and worker belong to different workspaces`,
      );
    }

    // Insert network interfaces, ignoring duplicates
    const interfacesToSave = networkInterfaces.map((ni) => ({
      workerId,
      internalNetworkId: networkId,
      interfaceName: ni.interfaceName,
      ipAddress: ni.ipAddress,
      cidr: ni.cidr,
      gatewayIp: ni.gatewayIp,
      gatewayMac: ni.gatewayMac,
    }));

    await this.networkInterfaceRepo
      .createQueryBuilder()
      .insert()
      .into(NetworkInterface)
      .values(interfacesToSave)
      .orIgnore()
      .execute();

    return { message: 'Connect success' };
  }

  public async enableAgentMode(workerId: string): Promise<void> {
    await this.setAgentMode(workerId, true);
  }

  public async setAgentMode(
    workerId: string,
    enabledAgentMode: boolean,
  ): Promise<void> {
    await this.repo.update(workerId, { enabledAgentMode });
  }

  public async handleRemoteExecuteResult(result: {
    id: string;
    sessionId: string;
    type: number;
    data: Uint8Array;
    exitCode: number;
  }) {
    const channel = `remote-execute:results:${result.sessionId}`;
    // The proto loader hands enums over as names. An image is binary, so it
    // travels as base64; everything else is text.
    const isImage =
      (result.type as unknown) === 'REMOTE_EXECUTE_RESULT_IMAGE' ||
      result.type === 5;
    const payload = JSON.stringify({
      id: result.id,
      sessionId: result.sessionId,
      type: result.type,
      data: Buffer.from(result.data).toString(isImage ? 'base64' : 'utf-8'),
      exitCode: result.exitCode,
    });

    Logger.log(
      `[handleRemoteExecuteResult] Publishing to ${channel}: ${payload.substring(0, 100)}`,
      'WorkersService',
    );

    await this.redisService.publish(channel, payload);
  }
}
