import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { GetManyBaseResponseDto } from '@/common/dtos/get-many-base.dto';
import { AuditActorType, AuditOutcome, BullMQName, CronSchedule, IntegrationType, JobRunType, JobStatus, Severity, ToolCategory } from '@/common/enums/enum';
import { TargetScopeType } from '@/modules/targets/enums/target.enums';
import { openVulnerabilityCondition } from '@/modules/vulnerabilities/open-vulnerability';
import { UserContextPayload } from '@/common/interfaces/app.interface';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { containsLikePattern } from '@/common/utils/like-pattern.util';
import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { EntityManager, In, Repository, SelectQueryBuilder } from 'typeorm';
import { AssetsService } from '../assets/assets.service';
import { hasCapability } from '../integrations/capabilities';
import { Integration } from '../integrations/entities/integration.entity';
import { sourceCodeHost } from '../integrations/repository-sync.plan';
import { Asset } from '../assets/entities/assets.entity';
import { IpObservation } from '../assets/entities/ip-observation.entity';
import { IpGeolocationService } from '../ip-geolocation/ip-geolocation.service';
import type { AuditContext } from '../audit/audit.service';
import { AuditService } from '../audit/audit.service';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import type { AssetDiscoveredPayload } from '../event-bridge/contracts/event-payloads';
import { EventBridgeService } from '../event-bridge/publishing/event-bridge.service';
import {
  WORKSPACE_DELETING_EVENT,
  type WorkspaceDeletingEvent,
} from '../workspaces/workspace.events';
import { WorkspacesService } from '../workspaces/workspaces.service';
import {
  BulkTargetResultDto,
  CreateMultipleTargetsDto,
  type CreateTargetDto,
  type GetTargetRepositoriesQueryDto,
  type TargetRepositoryDto,
  GetManyWorkspaceQueryParamsDto,
  TargetFiltersQueryDto,
  UpdateTargetDto,
} from './dto/targets.dto';
import { Target, TargetSource, TargetType } from './entities/target.entity';
import {
  type Cidr,
  cidrsOverlap,
  formatCidr,
  formatIPv4,
  parseCidr,
} from './cidr';
import { resolveTargetLogo } from './target-logo';
import { STALE_DAYS } from './target-overview.service';
import { EXPORT_CHUNK, type TargetExportRow } from './targets-export';
import { TargetSourceDto, toTargetSourceDto } from './target-source.dto';
import {
  ImportKnownAssetResultDto,
  ImportKnownAssetsDto,
  ImportKnownAssetsResponseDto,
} from './dto/import-known-assets.dto';
import {
  KNOWN_ASSETS_IMPORT_EVENT,
  normalizeKnownHostValue,
  prepareKnownAssetRows,
} from './known-assets';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';

/** Rows per INSERT — 4 bind params each, well under PostgreSQL's 65535 limit. */
export const ASSET_INSERT_CHUNK = 1000;

/**
 * Widest CIDR an untrusted source may add. Every IP becomes an asset and a
 * scan job per tool, so /24 (256 IPs) caps the scan load of one target.
 */
const MIN_CIDR_PREFIX = 24;

/**
 * GIT_ORG value: `<host>[:port]/<owner>[/<subgroup>…]`, lower-case — e.g.
 * `github.com/acme`, `gitlab.example.com/platform/backend`.
 */
const GIT_ORG_VALUE_REGEX =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?(\/[a-z0-9_.-]+)+$/;

/** Provider of a GIT_ORG target, recorded as its source. */
const GIT_ORG_SOURCES: Record<string, TargetSource> = {
  github: TargetSource.GITHUB,
  gitlab: TargetSource.GITLAB,
};

/** Strips trailing slashes in linear time (`/\/+$/` backtracks on many '/'). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/** Scan status of a target, over the jobs of its assets. */
const TARGET_STATUS_CASE = `CASE
        WHEN COUNT(CASE WHEN job.status = '${JobStatus.IN_PROGRESS}' THEN 1 END) > 0 THEN '${JobStatus.IN_PROGRESS}'
        WHEN COUNT(CASE WHEN job.status = '${JobStatus.PENDING}' THEN 1 END) > 0 THEN '${JobStatus.PENDING}'
        WHEN COUNT(CASE WHEN job.status = '${JobStatus.COMPLETED}' THEN 1 END) > 0 THEN '${JobStatus.COMPLETED}'
        ELSE '${JobStatus.COMPLETED}'
      END`;

@Injectable()
export class TargetsService implements OnModuleInit {
  private readonly logger = new Logger(TargetsService.name);

  constructor(
    @InjectRepository(Target)
    private readonly repo: Repository<Target>,
    @InjectRepository(Integration)
    private readonly integrationRepo: Repository<Integration>,
    private readonly workspacesService: WorkspacesService,
    public assetService: AssetsService,
    private eventEmitter: EventEmitter2,
    @InjectQueue(BullMQName.ASSETS_DISCOVERY_SCHEDULE)
    private scanScheduleQueue: Queue<Target>,
    private readonly auditService: AuditService,
    private readonly eventBridge: EventBridgeService,
    private readonly ipGeolocation: IpGeolocationService,
  ) {}

  async onModuleInit() {
    await this.handleUpdateScanSchedule();
  }

  /**
   * A workspace is being deleted: its targets go first, each with its
   * assets, jobs and findings (database cascade), in one statement.
   */
  @OnEvent(WORKSPACE_DELETING_EVENT, { promisify: true, suppressErrors: false })
  async onWorkspaceDeleting({ workspaceId }: WorkspaceDeletingEvent): Promise<void> {
    await this.repo.delete({ workspaceId });
  }

  /** The target, or null when it is not in this workspace. */
  findInWorkspace(id: string, workspaceId: string): Promise<Target | null> {
    return this.repo.findOne({ where: { id, workspaceId } });
  }

  /** Records that discovery (a scan or a repository sync) just ran on the target. */
  async markDiscovered(id: string): Promise<void> {
    await this.repo.update(id, { lastDiscoveredAt: new Date() });
  }

  /**
   * Re-runs discovery on a target: counts the re-scan and emits
   * `target.<type>.re-scan` for the matching workflow. A Git organization is
   * re-synced instead (`target.git_org.re-scan`).
   *
   * @param jobRunType - Recorded on the run: the target's scan schedule passes
   *   SCHEDULED, a user re-scan keeps MANUAL.
   * @throws NotFoundError when the target is not in the workspace, or a host
   *   target has lost its primary asset.
   * @throws ForbiddenError when a user re-scans in a banned workspace.
   */
  public async reScan(
    targetId: string,
    workspaceId: string,
    jobRunType: JobRunType = JobRunType.MANUAL,
  ): Promise<DefaultMessageResponseDto> {
    // The rescan runs inside the target's own workspace — assert the caller is
    // acting in that workspace before any worker jobs are dispatched.
    const target = await this.repo.findOne({
      where: { id: targetId, workspaceId },
    });

    if (!target) {
      throw new NotFoundError('Target not found');
    }

    // A banned workspace runs nothing. A user is told so (403); a schedule just
    // skips the tick, neither counts a re-scan that did not happen.
    // The target's own workspace: the schedule consumer passes no workspaceId.
    if (jobRunType === JobRunType.MANUAL) {
      await this.workspacesService.assertNotBanned(target.workspaceId);
    } else if (await this.workspacesService.isBanned(target.workspaceId)) {
      return { message: 'Scan skipped: the workspace is banned' };
    }

    // A Git organization has no primary host asset: "re-scan" means re-sync
    // its repositories, which RepositorySyncService does on this event (the
    // scan schedule lands here too). Scanning follows on `git_org.synced`.
    if (target.type === TargetType.GIT_ORG) {
      await this.repo.update(targetId, {
        reScanCount: target.reScanCount + 1,
      });
      this.eventEmitter.emit('target.git_org.re-scan', target);
      return { message: 'Repository sync started' };
    }

    if (!(await this.assetService.hasPrimaryAsset(targetId))) {
      throw new NotFoundError('Asset not found');
    }

    const reScanCount = target.reScanCount + 1;
    await this.repo.update(targetId, {
      reScanCount,
      lastDiscoveredAt: new Date(),
    });

    // The trigger name carries the target type (`ip.re-scan`, `cidr.re-scan`)
    // so the matching workflow runs — it used to be hard-coded to `domain`,
    // which ran domain discovery on IP and CIDR targets. The run type rides
    // along so TriggerWorkflowService records a scheduled run as scheduled.
    this.eventEmitter.emit(
      `target.${target.type.toLowerCase()}.re-scan`,
      target,
      { jobRunType },
    );

    return {
      message: 'Scan started',
    };
  }

  /**
   * Validates a target value based on its type.
   * For DOMAIN: Must be a valid root domain (not an IP address).
   * For CIDR: Must be a valid CIDR notation with a /24../32 prefix and public IP —
   *   EXCEPT for AWS-sourced CIDRs (`isTrustedCidrSource`), where private
   *   ranges and any prefix 1..32 are allowed (VPC/subnet CIDRs are private).
   * For IP: Must be a valid public IPv4 address.
   *
   * @param value - The target value to validate.
   * @param type - The type of target (DOMAIN, CIDR, or IP).
   * @param isInternalNetwork - Whether the target belongs to an internal network.
   * @param isTrustedCidrSource - Whether the source is trusted to supply private/any-prefix CIDRs.
   * @throws BadRequestException if validation fails.
   */
  private validateTargetValue(
    value: string,
    type: TargetType,
    isInternalNetwork: boolean = false,
    isTrustedCidrSource: boolean = false,
  ): void {
    if (type === TargetType.GIT_ORG) {
      if (!GIT_ORG_VALUE_REGEX.test(value)) {
        throw new InvalidInputError(
          `Invalid Git organization: "${value}" must look like github.com/<owner> or gitlab.example.com/<group>[/<subgroup>].`,
        );
      }
      return;
    }
    if (type === TargetType.DOMAIN) {
      // Validate root domain: must not be an IP address
      const ipRegex = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
      if (ipRegex.test(value)) {
        throw new InvalidInputError(
          `Invalid domain: "${value}" is an IP address. Use type IP for single IP addresses or CIDR for IP ranges.`,
        );
      }

      // Validate domain format: must be a valid root domain
      const domainRegex = /^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$/;
      if (!domainRegex.test(value)) {
        throw new InvalidInputError(
          `Invalid domain: "${value}" is not a valid root domain.`,
        );
      }
    } else if (type === TargetType.CIDR) {
      // Validate CIDR notation format: x.x.x.x/y
      const cidrRegex =
        /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
      const match = value.match(cidrRegex);

      if (!match) {
        throw new InvalidInputError(
          `Invalid CIDR: "${value}" is not a valid CIDR notation. Expected format: x.x.x.x/y`,
        );
      }

      // Validate each octet is 0-255
      const octets = [
        parseInt(match[1]),
        parseInt(match[2]),
        parseInt(match[3]),
        parseInt(match[4]),
      ];
      for (const octet of octets) {
        if (octet < 0 || octet > 255) {
          throw new InvalidInputError(
            `Invalid CIDR: "${value}" contains invalid IP octet. Each octet must be 0-255.`,
          );
        }
      }

      // Validate prefix is /24../32, unless the source is trusted (AWS).
      const prefix = parseInt(match[5]);
      if (!isTrustedCidrSource && (prefix < MIN_CIDR_PREFIX || prefix > 32)) {
        throw new InvalidInputError(
          `Invalid CIDR: "${value}" must use a prefix between /${MIN_CIDR_PREFIX} and /32.`,
        );
      }
      if (isTrustedCidrSource && (prefix < 1 || prefix > 32)) {
        throw new InvalidInputError(
          `Invalid CIDR: "${value}" contains an invalid prefix. Prefix must be 1-32.`,
        );
      }

      // Validate IP is public (not private/localhost/reserved) unless it's an internal network
      if (
        !isInternalNetwork &&
        !isTrustedCidrSource &&
        this.isPrivateIP(octets[0], octets[1])
      ) {
        throw new InvalidInputError(
          `Invalid CIDR: "${value}" is a private/reserved IP range. Only public IP ranges are allowed.`,
        );
      }
    } else if (type === TargetType.IP) {
      // Validate single IP address format: x.x.x.x
      const ipRegex = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
      const match = value.match(ipRegex);

      if (!match) {
        throw new InvalidInputError(
          `Invalid IP: "${value}" is not a valid IPv4 address. Expected format: x.x.x.x`,
        );
      }

      // Validate each octet is 0-255
      const octets = [
        parseInt(match[1]),
        parseInt(match[2]),
        parseInt(match[3]),
        parseInt(match[4]),
      ];
      for (const octet of octets) {
        if (octet < 0 || octet > 255) {
          throw new InvalidInputError(
            `Invalid IP: "${value}" contains invalid IP octet. Each octet must be 0-255.`,
          );
        }
      }

      // Validate IP is public (not private/localhost/reserved) unless it's an internal network
      if (!isInternalNetwork && this.isPrivateIP(octets[0], octets[1])) {
        throw new InvalidInputError(
          `Invalid IP: "${value}" is a private/reserved IP address. Only public IP addresses are allowed.`,
        );
      }
    }
  }

  /**
   * Checks if an IP address is private, reserved, or localhost.
   *
   * @param firstOctet - First octet of IP address
   * @param secondOctet - Second octet of IP address
   * @returns true if IP is private/reserved/localhost
   */
  private isPrivateIP(firstOctet: number, secondOctet: number): boolean {
    // 127.0.0.0/8 - Loopback (localhost)
    if (firstOctet === 127) return true;

    // 10.0.0.0/8 - Private
    if (firstOctet === 10) return true;

    // 172.16.0.0/12 - Private (172.16.0.0 - 172.31.255.255)
    if (firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31)
      return true;

    // 192.168.0.0/16 - Private
    if (firstOctet === 192 && secondOctet === 168) return true;

    // 169.254.0.0/16 - Link-local
    if (firstOctet === 169 && secondOctet === 254) return true;

    // 224.0.0.0/4 - Multicast
    if (firstOctet >= 224 && firstOctet <= 239) return true;

    // 240.0.0.0/4 - Reserved
    if (firstOctet >= 240 && firstOctet <= 255) return true;

    // 0.0.0.0/8 - "This" network
    if (firstOctet === 0) return true;

    return false;
  }

  /**
   * Expands a CIDR notation to every address in the range.
   *
   * ponytail: allocates the full array — AWS VPC/subnet CIDRs are /16../28, so
   * the widest is 65536 entries. If arbitrary-source wide CIDRs are ever
   * allowed, switch to streaming generation instead.
   *
   * @param cidr - CIDR notation (e.g., "10.0.0.0/16")
   * @returns Array of IP addresses in the range
   */
  private expandCIDRToIPs(cidr: string): string[] {
    const parsed = parseCidr(cidr);
    if (!parsed) {
      throw new InvalidInputError(`Invalid CIDR format: ${cidr}`);
    }

    const count = 2 ** (32 - parsed.prefix);
    const ips: string[] = [];
    for (let i = 0; i < count; i++) {
      ips.push(formatIPv4((parsed.network + i) >>> 0));
    }

    return ips;
  }

  /**
   * Rejects CIDRs that overlap another CIDR: an external CIDR target of the
   * workspace, or another CIDR in the same request. Overlapping blocks would
   * put the same IPs under two targets and scan them twice. This covers both
   * directions: a new block inside a wider one, and a new block that
   * contains a narrower one.
   */
  private async assertNoCidrOverlap(
    manager: EntityManager,
    workspaceId: string,
    targets: CreateTargetDto[],
  ): Promise<void> {
    const incoming = targets.filter((t) => t.type === TargetType.CIDR);
    if (incoming.length === 0) return;

    const existing = await manager
      .getRepository(Target)
      .createQueryBuilder('target')
      .where('target.workspaceId = :workspaceId', { workspaceId })
      .andWhere('target.type = :type', { type: TargetType.CIDR })
      .andWhere('target.internalNetworkId IS NULL')
      .select('target.value AS value')
      .getRawMany<{ value: string }>();

    const known: Array<{ value: string; cidr: Cidr }> = [];
    for (const { value } of existing) {
      const cidr = parseCidr(value);
      if (cidr) known.push({ value, cidr });
    }

    const conflicts: string[] = [];
    for (const target of incoming) {
      const cidr = parseCidr(target.value)!;
      const hit = known.find((k) => cidrsOverlap(k.cidr, cidr));
      if (hit) conflicts.push(`"${target.value}" overlaps "${hit.value}"`);
      known.push({ value: target.value, cidr });
    }

    if (conflicts.length > 0) {
      throw new InvalidInputError(
        `Overlapping CIDR ranges: ${conflicts.join(', ')}`,
      );
    }
  }

  /**
   * Retrieves a target entity by its ID.
   *
   * @param id - The ID of the target to retrieve.
   * @returns A promise that resolves to the target entity if found, otherwise null.
   */
  public async getTargetById(id: string, workspaceId: string): Promise<Target> {
    const result = (await this.repo
      .createQueryBuilder('targets')
      .leftJoin('targets.workspace', 'workspace')
      .leftJoin('workspace.workspaceMembers', 'workspaceMember')
      .leftJoin('targets.assets', 'asset')
      .leftJoin('asset.assetServices', 'assetService')
      .leftJoin('asset.jobs', 'job')
      .where('targets.id = :id', { id })
      .andWhere('targets.workspaceId = :workspaceId', { workspaceId })
      .select([
        'targets.id as id',
        'targets.value as value',
        'targets.type as type',
        'targets.source as source',
        'targets.lastDiscoveredAt as "lastDiscoveredAt"',
        `COALESCE(COUNT(DISTINCT "assetService"."id"), 0) AS "totalAssetServices"`,
        `CAST(COUNT(DISTINCT asset.id) FILTER (WHERE asset."isEnabled") AS INTEGER) AS "totalAssets"`,
        'targets.scanSchedule as "scanSchedule"',
        'targets.integrationId as "integrationId"',
        'targets.settings as settings',
        'targets.internalNetworkId as "internalNetworkId"',
        'targets.createdAt as "createdAt"',
        `CASE
        WHEN COUNT(CASE WHEN job.status = '${JobStatus.IN_PROGRESS}' THEN 1 END) > 0 THEN '${JobStatus.IN_PROGRESS}'
        WHEN COUNT(CASE WHEN job.status = '${JobStatus.PENDING}' THEN 1 END) > 0 THEN '${JobStatus.PENDING}'
        WHEN COUNT(CASE WHEN job.status = '${JobStatus.COMPLETED}' THEN 1 END) > 0 THEN '${JobStatus.COMPLETED}'
        ELSE '${JobStatus.COMPLETED}'
      END AS status`,
      ])
      .groupBy(
        'targets.id, targets.value, targets.type, targets.source, targets.lastDiscoveredAt, targets.scanSchedule, targets.integrationId, targets.settings, targets.internalNetworkId, targets.createdAt',
      )
      .getRawOne()) as Target;

    if (result) {
      const favicons =
        result.type === TargetType.GIT_ORG
          ? new Map<string, string>()
          : await this.getTargetFavicons([result.id]);
      result.logo = resolveTargetLogo(
        { type: result.type, value: result.value, source: String(result.source) },
        favicons.get(result.id),
      );
    }

    return result;
  }

  /**
   * Creates multiple targets in a single transaction, skipping duplicates.
   *
   * @param dto - The data transfer object containing array of target details.
   * @param workspaceId - The ID of the workspace to associate targets with.
   * @param userContext - The user's context data, which includes the user's ID.
   * @returns A promise that resolves to bulk creation result with created targets and skipped values.
   */
  public async createMultipleTargets(
    dto: CreateMultipleTargetsDto,
    workspaceId: string,
    userContext: UserContextPayload,
    internalNetworkId?: string,
    source?: TargetSource,
  ): Promise<BulkTargetResultDto> {
    const { targets } = dto;

    const trustedCidrSource = source === TargetSource.AWS;

    // GIT_ORG values are case-insensitive paths; store them lower-case so
    // the (workspace, value) uniqueness check cannot be dodged by casing.
    for (const target of targets) {
      if (target.type === TargetType.GIT_ORG) {
        target.value = trimTrailingSlashes(target.value.trim().toLowerCase());
      }
    }

    // Validate all targets before processing
    for (const target of targets) {
      const type = target.type || TargetType.DOMAIN;
      this.validateTargetValue(
        target.value,
        type,
        !!internalNetworkId,
        trustedCidrSource,
      );
    }

    // Manual CIDRs are stored by network address (203.0.113.17/28 →
    // 203.0.113.16/28) and must not overlap another CIDR. Internal-network
    // CIDRs keep the worker's spelling, which the interface list matches by
    // exact value. AWS is exempt: it imports VPCs together with the subnets
    // inside them.
    const isManualCidrSource = !internalNetworkId && !trustedCidrSource;
    if (isManualCidrSource) {
      for (const target of targets) {
        if (target.type === TargetType.CIDR) {
          target.value = formatCidr(parseCidr(target.value)!);
        }
      }
    }

    // Check if the workspace exists and the user is the owner
    await this.workspacesService.getWorkspaceByIdAndOwner(
      workspaceId,
      userContext,
    );

    const gitOrgSources = await this.resolveGitOrgIntegrations(
      targets,
      workspaceId,
    );

    const targetValues = targets.map((t) => t.value);
    // Assets created with the targets (primary asset, a CIDR's addresses),
    // announced once the transaction commits.
    let createdAssets: Array<{ id: string; target: { id: string } }> = [];
    const targetIps: string[] = [];

    // Use transaction to ensure atomicity
    const result = await this.repo.manager.transaction(
      async (transactionalEntityManager) => {
        // Query all existing workspace targets for the given values in one query
        const existingTargets = await transactionalEntityManager
          .getRepository(Target)
          .createQueryBuilder('target')
          .where('target.workspaceId = :workspaceId', { workspaceId })
          .andWhere('target.value IN (:...values)', { values: targetValues })
          .select([
            'target.value AS value',
            'target.internalNetworkId AS internalNetworkId',
          ])
          .getRawMany<{ value: string; internalNetworkId: string | null }>();

        const existingTargetsMap = new Map<string, Set<string | null>>();
        existingTargets.forEach((et) => {
          if (!existingTargetsMap.has(et.value)) {
            existingTargetsMap.set(et.value, new Set());
          }
          existingTargetsMap.get(et.value)!.add(et.internalNetworkId);
        });

        // Check for duplicates and throw error immediately if any found
        const duplicateValues: string[] = [];
        const newTargets = targets.filter((t) => {
          const networks = existingTargetsMap.get(t.value);
          if (!networks) return true;

          // External target: check if value exists in ANY network or as external
          if (!internalNetworkId) {
            duplicateValues.push(t.value);
            return false;
          }

          // Internal target: only skip if same value AND same network
          const isDuplicate = networks.has(internalNetworkId);
          if (isDuplicate) {
            duplicateValues.push(t.value);
          }
          return !isDuplicate;
        });

        if (duplicateValues.length > 0) {
          throw new InvalidInputError(
            `Target already exists: ${duplicateValues.join(', ')}`,
          );
        }

        if (isManualCidrSource) {
          await this.assertNoCidrOverlap(
            transactionalEntityManager,
            workspaceId,
            newTargets,
          );
        }

        const skippedValues: string[] = [];

        const createdTargets: Target[] = [];

        if (newTargets.length === 0) {
          return {
            created: createdTargets,
            skipped: skippedValues,
            totalRequested: targets.length,
            totalCreated: 0,
            totalSkipped: skippedValues.length,
          };
        }

        // Batch insert new targets
        const insertResult = await transactionalEntityManager
          .createQueryBuilder()
          .insert()
          .into(Target)
          .values(
            newTargets.map((t) => ({
              value: t.value,
              type: t.type || TargetType.DOMAIN,
              internalNetworkId: internalNetworkId,
              workspaceId: workspaceId,
              source:
                gitOrgSources.get(t.value) ?? source ?? TargetSource.MANUAL,
              ...(t.type === TargetType.GIT_ORG
                ? {
                    integrationId: t.integrationId,
                    settings: {
                      includeArchived: t.settings?.includeArchived ?? false,
                      includeForks: t.settings?.includeForks ?? false,
                    },
                  }
                : {}),
            })),
          )
          .execute();

        // Get all created target IDs
        const targetIds = insertResult.identifiers.map((id) => id.id as string);

        // Fetch all created targets
        const createdTargetEntities = await transactionalEntityManager
          .getRepository(Target)
          .findByIds(targetIds);

        // Create primary assets for all new targets using batch UPSERT
        const assetValues: Array<{
          id: string;
          target: { id: string };
          value: string;
          isPrimary: boolean;
        }> = [];
        const targetIpRows: Array<{
          workspaceId: string;
          assetId: string;
          ip: string;
          source: 'target_ip';
        }> = [];

        for (const target of createdTargetEntities) {
          // A Git organization has no host to probe: its assets are the
          // repositories, created by the repository sync (queued on the
          // `target.git_org.create` event below).
          if (target.type === TargetType.GIT_ORG) continue;
          if (target.type === TargetType.CIDR) {
            // Expand the CIDR range to one asset per IP.
            const ips = this.expandCIDRToIPs(target.value);
            ips.forEach((ip, index) => {
              const id = randomUUID();
              assetValues.push({
                id,
                target: { id: target.id },
                value: ip,
                isPrimary: index === 0, // First IP is primary
              });
              targetIpRows.push({
                workspaceId,
                assetId: id,
                ip,
                source: 'target_ip',
              });
              targetIps.push(ip);
            });
          } else if (target.type === TargetType.IP) {
            // For IP, create single asset record (similar to CIDR but only 1)
            const id = randomUUID();
            assetValues.push({
              id,
              target: { id: target.id },
              value: target.value,
              isPrimary: true,
            });
            targetIpRows.push({
              workspaceId,
              assetId: id,
              ip: target.value,
              source: 'target_ip',
            });
            targetIps.push(target.value);
          } else {
            // For DOMAIN, create single asset
            assetValues.push({
              id: randomUUID(),
              target: { id: target.id },
              value: target.value,
              isPrimary: true,
            });
          }
        }

        for (let i = 0; i < assetValues.length; i += ASSET_INSERT_CHUNK) {
          await transactionalEntityManager
            .createQueryBuilder()
            .insert()
            .into(Asset)
            // workspaceId: the tenant scope of every asset (see Asset.workspaceId).
            .values(
              assetValues
                .slice(i, i + ASSET_INSERT_CHUNK)
                .map((asset) => ({ ...asset, workspaceId })),
            )
            .orIgnore()
            .execute();
        }
        // IP/CIDR targets name their addresses directly, not through DNS.
        // Record them as IP observations so the asset's IP/geo facets work.
        for (let i = 0; i < targetIpRows.length; i += ASSET_INSERT_CHUNK) {
          await transactionalEntityManager
            .createQueryBuilder()
            .insert()
            .into(IpObservation)
            .values(targetIpRows.slice(i, i + ASSET_INSERT_CHUNK))
            .orIgnore()
            .execute();
        }
        createdAssets = assetValues;

        return {
          created: createdTargetEntities,
          skipped: skippedValues,
          totalRequested: targets.length,
          totalCreated: createdTargetEntities.length,
          totalSkipped: skippedValues.length,
        };
      },
    );

    // Best effort, after commit: geolocation enrichment must not fail target
    // creation. The sweep also discovers these observations if this fails.
    if (targetIps.length > 0) {
      void this.ipGeolocation
        .requestLookup(targetIps)
        .catch((error: unknown) => {
          this.logger.warn(
            `IP geolocation request failed for ${targetIps.length} target addresses: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }

    // Emit events and update scan schedules for all created targets (outside transaction)
    for (const target of result.created) {
      const typeToEvent = target.type.toLocaleLowerCase(); // e.g. DOMAIN -> domain, CIDR -> cidr
      this.eventEmitter.emit(`target.${typeToEvent}.create`, target);
    }

    // The target's own assets are new assets too: a project rule on the
    // hostname or on a CIDR must see them, and no scan rediscovers them (a
    // CIDR's addresses are never created again).
    const assetIdsByTarget = new Map<string, string[]>();
    for (const asset of createdAssets) {
      assetIdsByTarget.set(asset.target.id, [
        ...(assetIdsByTarget.get(asset.target.id) ?? []),
        asset.id,
      ]);
    }
    for (const [targetId, assetIds] of assetIdsByTarget) {
      await this.eventBridge.publishSafely(EVENT_CATALOG.asset.discovered, {
        workspaceId,
        outcome: 'success',
        resourceType: 'asset',
        payload: { targetId, assetIds } satisfies AssetDiscoveredPayload,
      });
    }

    return result;
  }

  /**
   * Imports known hostnames (with optional known IPs) into an existing DOMAIN
   * target. The target's apex is the only accepted scope; importing never
   * creates a target. Existing assets are reused, and a hostname that is
   * already its own DOMAIN target in this workspace is skipped with
   * `covered_by_target`.
   */
  public async importKnownAssets(
    targetId: string,
    dto: ImportKnownAssetsDto,
    workspaceId: string,
    userContext: UserContextPayload,
  ): Promise<ImportKnownAssetsResponseDto> {
    // Imported hosts are enabled and cannot be deleted individually, so keep
    // the same owner gate as target creation/deletion.
    await this.workspacesService.getWorkspaceByIdAndOwner(
      workspaceId,
      userContext,
    );
    const target = await this.findInWorkspace(targetId, workspaceId);
    if (!target) throw new NotFoundError('Target not found in workspace');
    if (target.type !== TargetType.DOMAIN) {
      throw new InvalidInputError(
        'Known hostnames can only be imported into a DOMAIN target',
      );
    }
    const apex = normalizeKnownHostValue(target.value);
    if (!apex) {
      throw new InvalidInputError('Target is not a valid DOMAIN target');
    }

    const prepared = prepareKnownAssetRows(dto.items, apex);
    const candidateHosts = [
      ...new Set(
        prepared
          .filter((row) => !row.problem && row.host)
          .map((row) => row.host as string),
      ),
    ];
    const batchId = randomUUID();
    const importedAt = new Date().toISOString();

    let results: ImportKnownAssetResultDto[] = [];
    let acceptedAssetIds: string[] = [];
    let discoveryAssetIds: string[] = [];
    let knownIps: string[] = [];

    await this.repo.manager.transaction(async (manager) => {
      const domainTargets = await manager.getRepository(Target).find({
        where: { workspaceId, type: TargetType.DOMAIN },
      });
      const targetByValue = new Map<string, Target>();
      for (const row of domainTargets) {
        const value = normalizeKnownHostValue(row.value);
        if (value) targetByValue.set(value, row);
      }

      // Only the requested hosts, and only id/value: no need to load the
      // target's whole asset set (or dnsRecords) on every import. The stored
      // value may keep the target's DOMAIN casing/trailing dot, so match its
      // canonical form instead of the raw column.
      const existingAssets = candidateHosts.length
        ? await manager
            .getRepository(Asset)
            .createQueryBuilder('asset')
            .select(['asset.id', 'asset.value', 'asset.isEnabled'])
            .where('asset.targetId = :targetId', { targetId: target.id })
            .andWhere("lower(rtrim(asset.value, '.')) IN (:...hosts)", {
              hosts: candidateHosts,
            })
            .getMany()
        : [];
      const existingByValue = new Map<
        string,
        { id: string; value: string; isEnabled?: boolean }
      >();
      for (const asset of existingAssets) {
        const value = normalizeKnownHostValue(asset.value);
        if (value) existingByValue.set(value, asset);
      }

      const toCreate = new Map<
        string,
        {
          value: string;
          target: { id: string };
          isPrimary: boolean;
          isEnabled: boolean;
          workspaceId: string;
          metadata: {
            knownImport: {
              importedAt: string;
              importedBy: string;
              batchId: string;
            };
          };
        }
      >();
      for (const row of prepared) {
        if (row.problem || !row.host) continue;
        if (existingByValue.has(row.host)) continue;
        const covering = targetByValue.get(row.host);
        if (covering && covering.id !== target.id) continue;
        if (toCreate.has(row.host)) continue;
        toCreate.set(row.host, {
          value: row.host,
          target: { id: target.id },
          isPrimary: false,
          isEnabled: true,
          workspaceId,
          metadata: {
            knownImport: {
              importedAt,
              importedBy: userContext.id,
              batchId,
            },
          },
        });
      }

      const created = [...toCreate.values()];
      for (let i = 0; i < created.length; i += ASSET_INSERT_CHUNK) {
        await manager
          .createQueryBuilder()
          .insert()
          .into(Asset)
          .values(created.slice(i, i + ASSET_INSERT_CHUNK))
          .orIgnore()
          .execute();
      }

      // Persisted IDs are assigned after the ignored insert. The batchId tells
      // our own row from a concurrent importer that won the unique
      // (value, targetId) race; a loser reports existing with that persisted
      // row's id rather than a generated UUID.
      const persisted = toCreate.size
        ? await manager.getRepository(Asset).find({
            select: { id: true, value: true, metadata: true },
            where: { targetId: target.id, value: In([...toCreate.keys()]) },
          })
        : [];
      const persistedByValue = new Map<
        string,
        { id: string; createdByThisImport: boolean }
      >();
      for (const asset of persisted) {
        const value = normalizeKnownHostValue(asset.value);
        if (!value) continue;
        const metadata = asset.metadata as
          | { knownImport?: { batchId?: unknown } }
          | null;
        persistedByValue.set(value, {
          id: asset.id,
          createdByThisImport: metadata?.knownImport?.batchId === batchId,
        });
      }

      const seenCreatedHosts = new Set<string>();
      const reEnableIds = new Set<string>();
      results = prepared.map((row): ImportKnownAssetResultDto => {
        const base = {
          index: row.index,
          value: row.value,
          ...(row.host ? { host: row.host } : {}),
        };
        if (row.problem) {
          return { ...base, status: 'rejected', reason: row.problem };
        }
        const host = row.host as string;
        // A hostname that already has its own target is covered by it even
        // when the current target also has a discovered asset for it. The
        // target's own apex is not "covered by another target".
        const covering = targetByValue.get(host);
        if (covering && covering.id !== target.id) {
          return {
            ...base,
            status: 'covered_by_target',
            target: { id: covering.id, value: covering.value },
          };
        }
        const existing = existingByValue.get(host);
        if (existing) {
          // Disabled rows are loaded by StepScopeLoader only when enabled;
          // make a matched existing host eligible rather than reporting it
          // accepted while its resolve run silently skips it.
          if (existing.isEnabled === false) reEnableIds.add(existing.id);
          return {
            ...base,
            ...(row.ip ? { ip: row.ip } : {}),
            status: 'existing',
            assetId: existing.id,
          };
        }
        const actual = persistedByValue.get(host);
        if (!actual) {
          throw new Error(`Imported asset was not persisted: ${host}`);
        }
        const status: ImportKnownAssetResultDto['status'] =
          actual.createdByThisImport && !seenCreatedHosts.has(host)
            ? 'created'
            : 'existing';
        seenCreatedHosts.add(host);
        return {
          ...base,
          ...(row.ip ? { ip: row.ip } : {}),
          status,
          assetId: actual.id,
        };
      });

      if (reEnableIds.size > 0) {
        await manager.update(
          Asset,
          { id: In([...reEnableIds]) },
          { isEnabled: true },
        );
      }

      const knownIpRows: Array<{
        workspaceId: string;
        assetId: string;
        ip: string;
        source: 'known_ip';
      }> = [];
      const acceptedIdSet = new Set<string>();
      const discoveryIdSet = new Set<string>();
      const ips = new Set<string>();
      for (const result of results) {
        if (
          (result.status !== 'created' && result.status !== 'existing') ||
          !result.assetId
        ) {
          continue;
        }
        acceptedIdSet.add(result.assetId);
        // Project scope rules may select an existing host by its CIDR/IP rule
        // once a repeat import adds/changes a known_ip observation, so those
        // assets are re-evaluated too (separate from the DNS scope below).
        if (result.status === 'created' || (result.status === 'existing' && result.ip)) {
          discoveryIdSet.add(result.assetId);
        }
        if (result.ip) {
          ips.add(result.ip);
          knownIpRows.push({
            workspaceId,
            assetId: result.assetId,
            ip: result.ip,
            source: 'known_ip',
          });
        }
      }
      acceptedAssetIds = [...acceptedIdSet];
      discoveryAssetIds = [...discoveryIdSet];
      knownIps = [...ips];

      for (let i = 0; i < knownIpRows.length; i += ASSET_INSERT_CHUNK) {
        await manager
          .createQueryBuilder()
          .insert()
          .into(IpObservation)
          .values(knownIpRows.slice(i, i + ASSET_INSERT_CHUNK))
          .orIgnore()
          .execute();
      }

      // A repeat import must not stack another resolve run on assets that
      // already have a pending/in-progress resolve-only job. The tool query
      // uses the declared `host` input kind, not a connector slug.
      if (acceptedAssetIds.length > 0) {
        const busyRows: Array<{ assetId: string }> = await manager.query(
          `SELECT DISTINCT j."assetId" AS "assetId"
             FROM jobs j
             JOIN tools t ON t.id = j."toolId"
            WHERE j."assetId" = ANY($1::uuid[])
              AND j.category = $4
              AND j.status IN ($2, $3)
              AND EXISTS (
                SELECT 1
                  FROM jsonb_array_elements(t.categories) c
                 WHERE c->>'name' = j.category
                   AND c->'inputs' ? 'host'
                   AND NOT (c->'inputs' ? 'target')
              )`,
          [
            acceptedAssetIds,
            JobStatus.PENDING,
            JobStatus.IN_PROGRESS,
            ToolCategory.SUBDOMAINS,
          ],
        );
        const busy = new Set(busyRows.map((row) => row.assetId));
        acceptedAssetIds = acceptedAssetIds.filter((id) => !busy.has(id));
      }
    });

    if (knownIps.length > 0) {
      void this.ipGeolocation.requestLookup(knownIps).catch((error: unknown) => {
        this.logger.warn(
          `IP geolocation request failed for ${knownIps.length} known imported addresses: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }

    // New assets are inventory changes for project scope rules too; an
    // existing asset that gained a known_ip is re-evaluated as well (a CIDR/
    // IP project rule may now select it). Existing assets with no new known IP
    // already had their chance to join (or be added manually).
    if (discoveryAssetIds.length > 0) {
      await this.eventBridge.publishSafely(EVENT_CATALOG.asset.discovered, {
        workspaceId,
        outcome: 'success',
        actor: { type: AuditActorType.User, id: userContext.id },
        resourceType: 'asset',
        payload: {
          targetId: target.id,
          assetIds: discoveryAssetIds,
        } satisfies AssetDiscoveredPayload,
      });
    }

    if (acceptedAssetIds.length > 0) {
      this.eventEmitter.emit(KNOWN_ASSETS_IMPORT_EVENT, target, {
        assetIds: acceptedAssetIds,
      });
    }

    const summary = { created: 0, existing: 0, coveredByTarget: 0, rejected: 0 };
    for (const result of results) {
      if (result.status === 'created') summary.created++;
      else if (result.status === 'existing') summary.existing++;
      else if (result.status === 'covered_by_target') summary.coveredByTarget++;
      else summary.rejected++;
    }
    return { targetId: target.id, results, summary };
  }

  /**
   * Looks up targets of a workspace by their values (single query).
   * Used for idempotent lookups before creating targets (e.g. integration
   * asset syncs). Returns only `id` + `value` of each match.
   *
   * @param workspaceId - The ID of the workspace.
   * @param values - Target values to match against.
   * @returns The matching targets (id + value).
   */
  /**
   * Validates the integration binding of every GIT_ORG target in a request
   * and returns the source to record per target value.
   *
   * A GIT_ORG target must name a SOURCE_CODE integration of the SAME
   * workspace (the id comes from the client — never trust it across tenants),
   * and its value must live on that integration's host. Other target types
   * must not carry an integration.
   */
  private async resolveGitOrgIntegrations(
    targets: CreateTargetDto[],
    workspaceId: string,
  ): Promise<Map<string, TargetSource>> {
    const sources = new Map<string, TargetSource>();
    for (const target of targets) {
      if (target.type !== TargetType.GIT_ORG && target.integrationId) {
        throw new InvalidInputError(
          `integrationId only applies to GIT_ORG targets ("${target.value}")`,
        );
      }
    }

    const gitOrgs = targets.filter((t) => t.type === TargetType.GIT_ORG);
    if (gitOrgs.length === 0) return sources;

    const missing = gitOrgs.filter((t) => !t.integrationId);
    if (missing.length > 0) {
      throw new InvalidInputError(
        `A Git organization needs a source-code integration: ${missing.map((t) => t.value).join(', ')}`,
      );
    }

    const ids = [...new Set(gitOrgs.map((t) => t.integrationId!))];
    const integrations = await this.integrationRepo.find({
      where: { id: In(ids), workspaceId },
    });
    const byId = new Map(integrations.map((i) => [i.id, i]));

    for (const target of gitOrgs) {
      const integration = byId.get(target.integrationId!);
      if (!integration) {
        throw new InvalidInputError(
          `Integration ${target.integrationId} not found in this workspace`,
        );
      }
      if (!hasCapability(integration, IntegrationType.SOURCE_CODE)) {
        throw new InvalidInputError(
          `Integration "${integration.name}" does not have the SOURCE_CODE capability`,
        );
      }
      // baseUrl is not a secret, so the stored config is readable as-is.
      const host = sourceCodeHost(integration.appType, integration.config);
      if (!target.value.startsWith(`${host}/`)) {
        throw new InvalidInputError(
          `"${target.value}" is not on ${host}, the host of integration "${integration.name}"`,
        );
      }
      sources.set(
        target.value,
        GIT_ORG_SOURCES[integration.appType] ?? TargetSource.MANUAL,
      );
    }
    return sources;
  }

  public async findByWorkspaceAndValues(
    workspaceId: string,
    values: string[],
  ): Promise<Target[]> {
    if (values.length === 0) return [];
    return this.repo
      .createQueryBuilder('target')
      .where('target.workspaceId = :workspaceId', { workspaceId })
      .andWhere('target.value IN (:...values)', { values })
      .select(['target.id', 'target.value'])
      .getMany();
  }

  /**
   * Targets of the workspace that match the list filters. Target-level
   * predicates only (`status` is an aggregate, see `havingStatus`): safe both
   * before and after aggregation. The workspace join stays because it drops
   * soft-deleted workspaces.
   */
  private filteredTargets(
    { value, type, scope, hasCritical, stale }: TargetFiltersQueryDto,
    workspaceId: string,
  ): SelectQueryBuilder<Target> {
    const qb = this.repo
      .createQueryBuilder('targets')
      .innerJoin('targets.workspace', 'workspace')
      .where('targets.workspaceId = :workspaceId', { workspaceId });

    if (value) {
      qb.andWhere('targets.value ILIKE :value', {
        value: containsLikePattern(value),
      });
    }

    if (type) {
      qb.andWhere('targets.type = :type', { type });
    }

    if (scope !== undefined) {
      if (scope === TargetScopeType.INTERNAL) {
        qb.andWhere('targets.internalNetworkId IS NOT NULL');
      } else {
        qb.andWhere('targets.internalNetworkId IS NULL');
      }
    }

    if (hasCritical) {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM vulnerabilities crit_v
            JOIN assets crit_a ON crit_a.id = crit_v."assetId"
           WHERE crit_a."targetId" = targets.id AND crit_v.severity = :critical
             AND ${openVulnerabilityCondition('crit_v')})`,
        { critical: Severity.CRITICAL },
      );
    }

    if (stale) {
      qb.andWhere(
        `(targets.lastDiscoveredAt IS NULL OR targets.lastDiscoveredAt < LOCALTIMESTAMP - interval '${STALE_DAYS} days')`,
      );
    }

    return qb;
  }

  /** `filteredTargets` with the asset and service counts and the scan status of each target. */
  private aggregatedTargets(
    filters: TargetFiltersQueryDto,
    workspaceId: string,
  ): SelectQueryBuilder<Target> {
    return this.filteredTargets(filters, workspaceId)
      .leftJoin('targets.assets', 'asset')
      .leftJoin('asset.assetServices', 'assetService')
      .leftJoin('asset.jobs', 'job')
      .select([
        'targets.id as id',
        'targets.value as value',
        'targets.type as type',
        'targets.source as "source"',
        'targets.lastDiscoveredAt as "lastDiscoveredAt"',
        'targets.reScanCount as "reScanCount"',
        'targets.scanSchedule as "scanSchedule"',
        'targets.internalNetworkId as "internalNetworkId"',
        `CAST(COUNT(DISTINCT "assetService"."id") AS INTEGER) AS "totalAssetServices"`,
        `CAST(COUNT(DISTINCT asset.id) FILTER (WHERE asset."isEnabled") AS INTEGER) AS "totalAssets"`,
        'targets.integrationId as "integrationId"',
        `${TARGET_STATUS_CASE} AS status`,
      ])
      .groupBy('targets.id');
  }

  /** Keeps the targets of an `aggregatedTargets` query that have this scan status. */
  private havingStatus(qb: SelectQueryBuilder<Target>, status: JobStatus): void {
    if (status === JobStatus.COMPLETED) {
      qb.having(
        `(${TARGET_STATUS_CASE}) = :status OR (COUNT(job.id) = 0 AND :status = '${JobStatus.COMPLETED}')`,
        { status },
      );
    } else {
      qb.having(`(${TARGET_STATUS_CASE}) = :status`, { status });
    }
  }

  /**
   * Retrieves a paginated list of targets associated with a specified workspace.
   *
   * @param id - The ID of the workspace for which to retrieve targets.
   * @param query - The query parameters to filter and paginate the targets.
   * @returns A promise that resolves to a paginated list of targets, including total count and pagination information.
   */
  public async getTargetsInWorkspace(
    query: GetManyWorkspaceQueryParamsDto,
    workspaceId: string,
  ): Promise<
    GetManyBaseResponseDto<
      Omit<Target, 'source'> & {
        source: TargetSourceDto;
        totalAssetServices: number;
        status: string;
        duration: number;
        logo: string | null;
      }
    >
  > {
    const {
      limit,
      page,
      sortBy,
      sortOrder,
      status,
    } = query;

    const offset = (page - 1) * limit;

    const filteredTargets = () => this.filteredTargets(query, workspaceId);
    const aggregated = () => this.aggregatedTargets(query, workspaceId);

    const sortColumn =
      sortBy in Target ? `targets.${sortBy}` : 'targets.createdAt';

    type TargetRow = Omit<Target, 'source'> & {
      source: unknown;
      duration: number;
    };
    let total: number;
    let targets: TargetRow[];

    if (status || sortBy === 'totalAssetServices' || sortBy === 'duration') {
      // Filtering or sorting on an aggregate: aggregate the whole workspace.
      const queryBuilder = aggregated();

      if (status) this.havingStatus(queryBuilder, status);

      if (sortBy === 'totalAssetServices' || sortBy === 'duration') {
        queryBuilder.orderBy(`"${sortBy}"`, sortOrder);
      } else {
        queryBuilder.orderBy(sortColumn, sortOrder);
      }

      // Not getCount(): it drops the GROUP BY but keeps the HAVING, so the status
      // would be tested once over all targets instead of per target.
      const [countSql, countParams] = queryBuilder
        .clone()
        .select('targets.id')
        .orderBy()
        .getQueryAndParameters();
      const [{ count }] = await this.repo.query<[{ count: number }]>(
        `SELECT COUNT(*)::int AS count FROM (${countSql}) matched`,
        countParams,
      );
      total = count;
      targets = await queryBuilder.limit(limit).offset(offset).getRawMany();
    } else {
      // Page first on the targets table alone, then aggregate only that page:
      // joining assets/services/jobs for every target before LIMIT is what
      // made this slow on large workspaces.
      const pageQuery = filteredTargets()
        .select('targets.id', 'id')
        .orderBy(sortColumn, sortOrder);

      total = await pageQuery.getCount();
      const pageIds = (
        await pageQuery.limit(limit).offset(offset).getRawMany<{ id: string }>()
      ).map((row) => row.id);

      if (pageIds.length === 0) {
        return getManyResponse({ query, data: [], total });
      }

      const rows: TargetRow[] = await aggregated()
        .andWhere('targets.id IN (:...pageIds)', { pageIds })
        .getRawMany();
      const position = new Map(pageIds.map((id, index) => [id, index]));
      targets = rows.sort(
        (a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0),
      );
    }

    const favicons = await this.getTargetFavicons(
      targets
        .filter((row) => row.type !== TargetType.GIT_ORG)
        .map((row) => row.id),
    );

    // Enrich each raw source value into its display DTO (label + icon).
    const data = targets.map((row) => ({
      ...row,
      source: toTargetSourceDto(String(row.source)),
      logo: resolveTargetLogo(
        { type: row.type, value: row.value, source: String(row.source) },
        favicons.get(row.id),
      ),
    }));

    return getManyResponse({ query, data, total });
  }

  /**
   * Favicon of the asset whose value equals its target's value, per target —
   * an https one first (no mixed content in the console), then the newest.
   * One query for the whole page, kept out of the aggregated list query so it
   * cannot skew its counts.
   */
  private async getTargetFavicons(
    targetIds: string[],
  ): Promise<Map<string, string>> {
    if (targetIds.length === 0) return new Map();
    const rows: { targetId: string; faviconUrl: string }[] =
      await this.repo.query(
        `SELECT DISTINCT ON (asset."targetId")
           asset."targetId" AS "targetId",
           hr.favicon_url AS "faviconUrl"
         FROM assets asset
         INNER JOIN targets target ON target.id = asset."targetId"
           AND target.value = asset.value
         INNER JOIN asset_services service ON service."assetId" = asset.id
         INNER JOIN http_responses hr ON hr."assetServiceId" = service.id
         WHERE asset."targetId" = ANY($1)
           AND hr.favicon_url IS NOT NULL
           AND hr.favicon_url <> ''
         ORDER BY asset."targetId",
           (hr.favicon_url LIKE 'https://%') DESC,
           hr."createdAt" DESC`,
        [targetIds],
      );
    return new Map(rows.map((row) => [row.targetId, row.faviconUrl]));
  }

  /**
   * Permanently deletes a target and all its associated data (assets, vulnerabilities, jobs).
   * The target must belong to the specified workspace, and the requesting user must be the owner.
   *
   * @param id - The ID of the target to be deleted.
   * @param workspaceId - The ID of the workspace that the target belongs to.
   * @param userContext - The user's context data, which includes the user's ID.
   * @throws NotFoundException if the target is not found in the workspace.
   * @returns A response indicating the target was successfully deleted.
   */
  public async deleteTarget(
    id: string,
    workspaceId: string,
    userContext: UserContextPayload,
    auditContext?: AuditContext,
  ) {
    await this.workspacesService.getWorkspaceByIdAndOwner(
      workspaceId,
      userContext,
    );

    const target = await this.repo.findOneBy({ id, workspaceId });

    if (!target) {
      throw new NotFoundError('Target not found in workspace');
    }

    await this.repo.delete(id);

    // The interceptor cannot see the deleted entity (its changes config only
    // receives body + result), so the before-state is recorded here, in the
    // service, where the entity is still in hand. Best-effort like the
    // interceptor path: a failing audit write must never fail the delete.
    if (auditContext) {
      await this.auditService.auditSafely({
        workspaceId,
        ...auditContext,
        action: 'target.deleted',
        resourceType: 'target',
        resourceId: id,
        changes: {
          value: { before: target.value },
          type: { before: target.type },
          ...(target.scanSchedule
            ? { scanSchedule: { before: target.scanSchedule } }
            : {}),
        },
        outcome: AuditOutcome.Success,
      });
    }

    return { message: 'Target deleted successfully' };
  }

  /**
   * Updates a target.
   *
   * @param id - The ID of the target to be updated.
   * @param dto - The data transfer object containing the target details to be updated.
   * @throws NotFoundException if the target is not found.
   * @returns The updated target entity.
   */
  public async updateTarget(
    id: string,
    dto: UpdateTargetDto,
    workspaceId: string,
  ) {
    const target = await this.repo.findOneBy({ id, workspaceId });
    if (!target) {
      throw new NotFoundError('Target not found');
    }

    if (dto.settings !== undefined && target.type !== TargetType.GIT_ORG) {
      throw new InvalidInputError(
        'settings only apply to Git organization targets',
      );
    }

    let jobId: string | undefined;
    // If scanSchedule was updated, also update the job in BullMQ
    if (dto.scanSchedule !== undefined) {
      const job = await this.updateTargetScanScheduleJob(
        target,
        dto.scanSchedule,
      );
      if (job) {
        jobId = job.repeatJobKey;
      }
    }

    // Update the target in the database
    const result = await this.repo.update(id, {
      ...(dto.scanSchedule !== undefined
        ? { scanSchedule: dto.scanSchedule }
        : {}),
      ...(dto.settings !== undefined
        ? {
            settings: {
              ...(target.settings ?? {}),
              ...dto.settings,
            },
          }
        : {}),
      jobId,
    });

    // New filters (archived/forks) take effect on the next sync — run it now
    // so the repository list reflects them immediately.
    if (dto.settings !== undefined) {
      this.eventEmitter.emit('target.git_org.re-scan', target);
    }

    return result;
  }

  /**
   * Repositories (assets) of a GIT_ORG target, newest-pushed first, with the
   * provider details flattened out of `metadata`.
   */
  public async getTargetRepositories(
    id: string,
    workspaceId: string,
    query: GetTargetRepositoriesQueryDto,
  ): Promise<GetManyBaseResponseDto<TargetRepositoryDto>> {
    const target = await this.repo.findOneBy({ id, workspaceId });
    if (!target) {
      throw new NotFoundError('Target not found');
    }
    if (target.type !== TargetType.GIT_ORG) {
      throw new InvalidInputError(
        'Repositories only exist on Git organization targets',
      );
    }

    const { page, limit, search, isEnabled } = query;
    const qb = this.repo.manager
      .getRepository(Asset)
      .createQueryBuilder('asset')
      .where('asset.targetId = :id', { id });
    if (search) {
      qb.andWhere("asset.value ILIKE :search ESCAPE '\\'", {
        search: containsLikePattern(search),
      });
    }
    if (isEnabled !== undefined) {
      qb.andWhere('asset.isEnabled = :isEnabled', { isEnabled });
    }
    qb.orderBy('asset.isEnabled', 'DESC')
      .addOrderBy(`asset.metadata->>'pushedAt'`, 'DESC', 'NULLS LAST')
      .addOrderBy('asset.value', 'ASC')
      .skip((page - 1) * limit)
      .take(limit);

    const [assets, total] = await qb.getManyAndCount();
    const data = assets.map((asset): TargetRepositoryDto => {
      const meta = asset.metadata ?? {};
      return {
        id: asset.id,
        value: asset.value,
        isEnabled: asset.isEnabled,
        fullName:
          typeof meta.fullName === 'string' ? meta.fullName : asset.value,
        url: typeof meta.url === 'string' ? meta.url : `https://${asset.value}`,
        defaultBranch: (meta.defaultBranch as string | null) ?? null,
        private: meta.private === true,
        archived: meta.archived === true,
        fork: meta.fork === true,
        pushedAt: (meta.pushedAt as string | null) ?? null,
        createdAt: asset.createdAt,
      };
    });
    return getManyResponse({ query, data, total });
  }

  /**
   * Handles scheduling of targets for rescan based on their scan schedules.
   *
   * This function is scheduled to run every day at 00:00.
   * It retrieves all targets with a scan schedule, and adds a new BullMQ job for each target.
   * The BullMQ job will trigger a rescan of the target every time it runs according to its cron schedule.
   */

  private async updateTargetScanScheduleJob(
    target: Target,
    scanSchedule: CronSchedule,
  ): Promise<Job<Target> | null> {
    // Remove any existing jobs for this target
    if (target.jobId) {
      await this.scanScheduleQueue.removeJobScheduler(target.jobId);
    }
    if (scanSchedule !== CronSchedule.DISABLED) {
      const job = await this.scanScheduleQueue.add(
        target.id, // Job name is the target ID
        { id: target.id } as Target,
        {
          repeat: {
            pattern: scanSchedule,
          },
        },
      );

      return job;
    }
    return null;
  }

  /**
   * Handles updating scan schedules for all targets.
   */
  async handleUpdateScanSchedule(): Promise<void> {
    const targetSchedules = await this.repo
      .createQueryBuilder('target')
      .select(['target.value', 'target.id', 'target.scanSchedule'])
      .where('target.scanSchedule IS NOT NULL')
      .andWhere('target.jobId IS NULL')
      .getMany();

    if (targetSchedules.length === 0) return;

    // Add new jobs to the queue with targetId as job name and cron schedule
    for (const target of targetSchedules) {
      const job = await this.updateTargetScanScheduleJob(
        target,
        target.scanSchedule,
      );
      if (job) {
        await this.repo.update(target.id, { jobId: job.repeatJobKey });
      }
    }
  }

  /**
   * Every target that matches the list filters, oldest first, for an export.
   * The asset counts and scan status are read only when asked for or filtered
   * on, see `aggregatesByTarget`.
   *
   * @param withAggregates - Also read `status`, `totalAssets` and `totalAssetServices`.
   */
  public async getTargetsForExport(
    filters: TargetFiltersQueryDto,
    workspaceId: string,
    withAggregates: boolean,
  ): Promise<TargetExportRow[]> {
    const targets = await this.filteredTargets(filters, workspaceId)
      .select([
        'targets.id as id',
        'targets.value as value',
        'targets.type as type',
        'targets.source as "source"',
        'targets.lastDiscoveredAt as "lastDiscoveredAt"',
        'targets.reScanCount as "reScanCount"',
        'targets.scanSchedule as "scanSchedule"',
        'targets.internalNetworkId as "internalNetworkId"',
        'targets.integrationId as "integrationId"',
        'targets.createdAt as "createdAt"',
      ])
      .orderBy('targets.createdAt', 'ASC')
      .addOrderBy('targets.id', 'ASC')
      .getRawMany<TargetExportRow>();
    if (!withAggregates && !filters.status) return targets;

    const rows: TargetExportRow[] = [];
    for (let i = 0; i < targets.length; i += EXPORT_CHUNK) {
      const chunk = targets.slice(i, i + EXPORT_CHUNK);
      const aggregates = await this.aggregatesByTarget(
        chunk.map((target) => target.id),
        workspaceId,
      );
      for (const target of chunk) {
        const row = { ...target, ...aggregates.get(target.id) };
        if (!filters.status || row.status === filters.status) rows.push(row);
      }
    }
    return rows;
  }

  /**
   * The counts and scan status of `aggregatedTargets` for these targets.
   * Services and jobs are read by separate queries: joined together they give
   * a row per service and job of every asset.
   */
  private async aggregatesByTarget(
    ids: string[],
    workspaceId: string,
  ): Promise<Map<string, Partial<TargetExportRow>>> {
    const byAsset = () =>
      this.repo
        .createQueryBuilder('targets')
        .leftJoin('targets.assets', 'asset')
        .where('targets.workspaceId = :workspaceId', { workspaceId })
        .andWhere('targets.id IN (:...ids)', { ids })
        .groupBy('targets.id');

    const jobs = await byAsset()
      .leftJoin('asset.jobs', 'job')
      .select([
        'targets.id as id',
        `CAST(COUNT(DISTINCT asset.id) FILTER (WHERE asset."isEnabled") AS INTEGER) AS "totalAssets"`,
        `${TARGET_STATUS_CASE} AS status`,
      ])
      .getRawMany<{ id: string; totalAssets: number; status: string }>();
    const services = await byAsset()
      .leftJoin('asset.assetServices', 'assetService')
      .select([
        'targets.id as id',
        `CAST(COUNT("assetService"."id") AS INTEGER) AS "totalAssetServices"`,
      ])
      .getRawMany<{ id: string; totalAssetServices: number }>();

    const aggregates = new Map<string, Partial<TargetExportRow>>(
      jobs.map(({ id, ...counts }) => [id, counts]),
    );
    for (const { id, totalAssetServices } of services) {
      aggregates.set(id, { ...aggregates.get(id), totalAssetServices });
    }
    return aggregates;
  }
}
