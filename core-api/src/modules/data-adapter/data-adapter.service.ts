import { ScreenshotPayload } from '@/common/interfaces/app.interface';
import { JobDataResultType } from '@/common/types/app.types';
import { Injectable, Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import * as crypto from 'crypto';
import { isIP } from 'node:net';
import { DataSource, EntityManager, InsertResult } from 'typeorm';
import {
  Severity,
  TargetType,
  ToolCategory,
  VulnerabilityDetectionStatus,
  VulnerabilityDiscoveredBy,
  VulnerabilityEventType,
  VulnerabilityReviewStatus,
  VulnerabilitySourceKind,
} from '../../common/enums/enum';
import { AssetService } from '../assets/entities/asset-services.entity';
import { serviceForUrl } from './url-owner';
import { Asset } from '../assets/entities/assets.entity';
import { DiscoveredUrl } from '../assets/entities/discovered-url.entity';
import { DnsRecord } from '../assets/entities/dns-record.entity';
import { HttpResponse } from '../assets/entities/http-response.entity';
import { HttpResponseTechnology } from '../assets/entities/http-response-technology.entity';
import { HttpStatusCode } from '../assets/entities/http-status-code.entity';
import { IpObservation } from '../assets/entities/ip-observation.entity';
import { Port } from '../assets/entities/ports.entity';
import { TlsCertificate } from '../assets/entities/tls-certificate.entity';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { EventBridgeService } from '../event-bridge/publishing/event-bridge.service';
import type {
  AssetDiscoveredPayload,
  VulnerabilityDetectedPayload,
} from '../event-bridge/contracts/event-payloads';
import { IpGeolocationService } from '../ip-geolocation/ip-geolocation.service';
import { StorageService } from '../storage/storage.service';
import { toDetectedVulnerability } from '../vulnerabilities/detected-vulnerability';
import { VulnerabilityEvent } from '../vulnerabilities/entities/vulnerability-event.entity';
import { VulnerabilitySource } from '../vulnerabilities/entities/vulnerability-source.entity';
import { Vulnerability } from '../vulnerabilities/entities/vulnerability.entity';
import {
  insertInChunks,
  loadVulnerabilitySettings,
  scanScopeKey,
} from '../vulnerabilities/vulnerability-lifecycle';
import {
  computeDueAt,
  resolveVulnerabilitySettings,
} from '../vulnerabilities/vulnerability-settings';
import { WorkspacesService } from '../workspaces/workspaces.service';
import type { Job } from '../jobs-registry/entities/job.entity';
import { DataAdapterInput } from './data-adapter.interface';
import { resolveToolCategory } from '../tools/tool-categories';
import { isResolveOnlyInputs } from '../tools/tool-io';

/**
 * A SUBDOMAINS job is resolve-only when its category spec declares the `host`
 * input instead of `target` (dnsx) — never by connector slug. A future
 * resolver or a renamed connector follows the same rule.
 */
function isResolveOnlySubdomainsJob(job: Job): boolean {
  if (
    job.category !== ToolCategory.SUBDOMAINS ||
    !job.tool?.categories?.length
  ) {
    return false;
  }
  const spec = resolveToolCategory(job.tool, job.category);
  return isResolveOnlyInputs(spec.inputs);
}

/**
 * Convert a protobuf Timestamp ({seconds, nanos}) to a Date.
 * Also handles Date instances, ISO strings, and epoch numbers.
 */
function normalizeTimestamp(val: unknown): Date | undefined {
  if (val === null || val === undefined) return undefined;
  if (val instanceof Date) return val;
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    return isNaN(d.getTime()) ? undefined : d;
  }
  if (typeof val === 'object' && 'seconds' in val) {
    const sec = Number((val as { seconds: string | number }).seconds);
    return isNaN(sec) ? undefined : new Date(sec * 1000);
  }
  return undefined;
}

/**
 * Merge the DNS records of the primary asset with freshly discovered apex
 * records. Values are unioned per record type key (A, AAAA, CNAME, MX, NS,
 * SOA, TXT) and deduped; keys present on only one side are kept. Null or
 * undefined sides are treated as empty so a re-sync never wipes previously
 * discovered records.
 */
export function mergeDnsRecords(
  current: Record<string, string[]> | null | undefined,
  incoming: Record<string, string[]> | null | undefined,
): Record<string, string[]> {
  const currentSafe = current ?? {};
  const incomingSafe = incoming ?? {};
  const merged: Record<string, string[]> = {};
  const keys = new Set<string>([
    ...Object.keys(currentSafe),
    ...Object.keys(incomingSafe),
  ]);
  for (const key of keys) {
    merged[key] = [
      ...new Set([...(currentSafe[key] ?? []), ...(incomingSafe[key] ?? [])]),
    ];
  }
  return merged;
}

/**
 * Whether a dnsRecords object carries at least one non-empty record value.
 * Vercel's connector sends the seven-key shape with empty arrays because its
 * API exposes no DNS; that must not turn an unfilled (NULL) row into a
 * permanently "filled" one, and an all-empty stored object stays repairable.
 */
export function hasUsableDnsRecords(records: unknown): boolean {
  if (!records || typeof records !== 'object' || Array.isArray(records)) {
    return false;
  }
  return Object.values(records as Record<string, unknown>).some(
    (values) =>
      Array.isArray(values) &&
      values.some((value) => typeof value === 'string' && value.trim() !== ''),
  );
}

/**
 * Facet rows mirroring one asset's `dnsRecords` json: every record goes to
 * `dns_records`, valid A/AAAA addresses also go to `ip_observations`.
 */
export function toDnsFacetRows(
  assetId: string,
  records: Record<string, unknown> | null | undefined,
): {
  dnsRows: Array<{ assetId: string; recordType: string; value: string }>;
  ipRows: Array<{ assetId: string; ip: string; source: 'dns_a' | 'dns_aaaa' }>;
} {
  const dnsRows: Array<{ assetId: string; recordType: string; value: string }> = [];
  const ipRows: Array<{ assetId: string; ip: string; source: 'dns_a' | 'dns_aaaa' }> = [];
  for (const [rawType, values] of Object.entries(records ?? {})) {
    if (!Array.isArray(values)) continue;
    const recordType = rawType.toUpperCase();
    for (const value of new Set(values)) {
      if (typeof value !== 'string' || value === '') continue;
      dnsRows.push({ assetId, recordType, value });
      if (recordType === 'A' && isIP(value) === 4) {
        ipRows.push({ assetId, ip: value, source: 'dns_a' });
      } else if (recordType === 'AAAA' && isIP(value) === 6) {
        ipRows.push({ assetId, ip: value, source: 'dns_aaaa' });
      }
    }
  }
  return { dnsRows, ipRows };
}

/**
 * Scanner-derived vulnerability columns refreshed from the incoming finding on
 * a fingerprint conflict. `firstDetectedDate`, the lifecycle/review columns and
 * the `analyze*` fields are deliberately excluded so a re-scan cannot reset
 * provenance, triage, or AI-analysis state (the lifecycle columns move through
 * {@link rescanConflictClause} instead).
 */
const RESCAN_OVERWRITE_COLUMNS = [
  'updatedAt',
  'lastSeenDate',
  'name',
  'description',
  'synopsis',
  'severity',
  'tags',
  'references',
  'authors',
  'affectedUrl',
  'ipAddress',
  'host',
  'ports',
  'cvssMetric',
  'cvssScore',
  'epssScore',
  'vprScore',
  'cveId',
  'bidId',
  'cweId',
  'ceaId',
  'iava',
  'cveUrl',
  'cweUrl',
  'solution',
  'extractorName',
  'extractedResults',
  'publicationDate',
  'modificationDate',
  'filePath',
  'lineStart',
  'lineEnd',
  'commit',
  'packageName',
  'installedVersion',
  'fixedVersion',
] as const;

/**
 * Code-finding fields. The gRPC loader fills absent proto3 scalars with
 * defaults ('' / 0), so a host finding would otherwise store empty strings
 * and zero line numbers; they are stored as NULL instead.
 */
const CODE_FINDING_FIELDS = [
  'lineStart',
  'lineEnd',
  'commit',
  'packageName',
  'installedVersion',
  'fixedVersion',
] as const;

function normalizeCodeFields(
  values: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const field of CODE_FINDING_FIELDS) {
    const value = values[field];
    normalized[field] = value === '' || value === 0 || value === undefined ? null : value;
  }
  return normalized;
}

/**
 * Deduplication key of a finding.
 *
 * Host findings keep the historical name + asset + tool key, so every
 * existing row still matches on re-scan — whatever `fingerprint` a legacy
 * payload happens to carry is ignored for them.
 *
 * Findings on a repository asset (GIT_ORG target) append the connector's own
 * per-finding identity (rule + file + line…), so several findings of one rule
 * in one repository stay distinct instead of collapsing into one row.
 */
export function vulnerabilityFingerprint(args: {
  name: string;
  assetId: string;
  // Optional only because Tool.id is; interpolated exactly as before.
  toolId: string | undefined;
  /** True for repository assets; only then is sourceFingerprint used. */
  isRepositoryAsset: boolean;
  sourceFingerprint?: unknown;
}): string {
  const source =
    args.isRepositoryAsset &&
    typeof args.sourceFingerprint === 'string' &&
    args.sourceFingerprint !== ''
      ? `-${args.sourceFingerprint}`
      : '';
  return crypto
    .createHash('md5')
    .update(`${args.name}-${args.assetId}-${args.toolId}${source}`)
    .digest('hex');
}

/**
 * Columns an incoming finding may omit. `updatedAt`/`lastSeenDate` are always
 * stamped by the ingest, so only the optionals need preserving.
 */
const RESCAN_PRESERVE_COLUMNS = RESCAN_OVERWRITE_COLUMNS.filter(
  (column) => column !== 'updatedAt' && column !== 'lastSeenDate',
);

/**
 * Lifecycle and review columns. A connector payload never sets them: they are
 * stripped from the incoming finding and stamped by the ingest.
 */
const LIFECYCLE_FIELDS = [
  'detectionStatus',
  'timesDetected',
  'resurfacedCount',
  'missedScans',
  'scanScopeKey',
  'lastSeenJobHistoryId',
  'fixedAt',
  'fixedByJobHistoryId',
  'fixClaimedAt',
  'fixClaimedById',
  'dueAt',
  'reviewStatus',
  'reviewedById',
  'reviewedAt',
  'reviewNote',
  'discoveredBy',
  'sources',
  'vulnerabilityDismissal',
  'analyzeStatus',
  'analyzeResult',
] as const;

/**
 * ON CONFLICT clause of the vulnerability upsert. On a re-detection it
 * refreshes the scanner columns and the last sighting (run, scope, date),
 * resets the missed-scan counter, counts the run once (same rule as
 * `project_vulnerabilities.timesSeen`) and moves the lifecycle:
 *
 * - new → active, resurfaced → active: seen again in a different run;
 * - fixed → resurfaced: the fix did not hold. The fix (and any fix claim) is
 *   cleared, `resurfacedCount` grows, and with `restartSlaOnResurface` the SLA
 *   deadline restarts from now (EXCLUDED."dueAt" was computed from now).
 *
 * Every right-hand side reads the row as it was before the update, so the
 * CASEs agree with each other. Rows under review (AI proposals) are never
 * touched — their `ai-` fingerprints cannot collide with a scan's anyway.
 */
export function rescanConflictClause(restartSlaOnResurface: boolean): string {
  const v = '"vulnerabilities"';
  const newRun = `${v}."lastSeenJobHistoryId" IS DISTINCT FROM EXCLUDED."lastSeenJobHistoryId"`;
  const wasFixed = `${v}."detectionStatus" = '${VulnerabilityDetectionStatus.FIXED}'`;
  const clearedOnResurface = (column: string) =>
    `"${column}" = CASE WHEN ${wasFixed} THEN NULL ELSE ${v}."${column}" END`;
  const set = [
    ...RESCAN_OVERWRITE_COLUMNS.map((column) => `"${column}" = EXCLUDED."${column}"`),
    `"lastSeenJobHistoryId" = EXCLUDED."lastSeenJobHistoryId"`,
    `"scanScopeKey" = EXCLUDED."scanScopeKey"`,
    `"missedScans" = 0`,
    `"timesDetected" = ${v}."timesDetected" + CASE WHEN ${newRun} THEN 1 ELSE 0 END`,
    `"detectionStatus" = CASE
       WHEN ${wasFixed} THEN '${VulnerabilityDetectionStatus.RESURFACED}'
       WHEN ${v}."detectionStatus" IN ('${VulnerabilityDetectionStatus.NEW}', '${VulnerabilityDetectionStatus.RESURFACED}') AND ${newRun}
         THEN '${VulnerabilityDetectionStatus.ACTIVE}'
       ELSE ${v}."detectionStatus" END`,
    `"resurfacedCount" = ${v}."resurfacedCount" + CASE WHEN ${wasFixed} THEN 1 ELSE 0 END`,
    clearedOnResurface('fixedAt'),
    clearedOnResurface('fixedByJobHistoryId'),
    clearedOnResurface('fixClaimedAt'),
    clearedOnResurface('fixClaimedById'),
    restartSlaOnResurface
      ? `"dueAt" = CASE WHEN ${wasFixed} THEN EXCLUDED."dueAt" ELSE ${v}."dueAt" END`
      : `"dueAt" = ${v}."dueAt"`,
  ];
  return `("fingerprint") DO UPDATE SET ${set.join(', ')} WHERE ${v}."reviewStatus" = '${VulnerabilityReviewStatus.APPROVED}'`;
}

/**
 * Rows per INSERT statement for the vulnerability upsert. Postgres' extended
 * query protocol caps a prepared statement at 65535 parameters; a row here is
 * ~45 columns, so a bulk insert of a couple thousand findings overflows the
 * cap and the whole batch is rejected by the driver ("bind message has N
 * parameter formats but 0 parameters"). 500 rows ≈ 22.5k parameters keeps a
 * comfortable margin under the cap while limiting round-trips.
 */
export const VULNERABILITY_INSERT_CHUNK_SIZE = 500;

/**
 * Split a httpx tech string on the FIRST ':' only — versions may contain
 * further colons. Returns [name, version|null]; empty input → null.
 */
export function splitTechString(
  raw: string,
): { name: string; version: string | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const idx = trimmed.indexOf(':');
  if (idx < 0) return { name: trimmed, version: null };
  const name = trimmed.slice(0, idx).trim();
  if (!name) return null;
  const version = trimmed.slice(idx + 1).trim() || null;
  return { name, version };
}

/**
 * Flatten the httpx `tls` jsonb payload into a TlsCertificate row. Unknown or
 * malformed date strings become null (never throw — ingest must not fail on
 * dirty scanner data).
 */
export function toTlsCertificateRow(
  tls: Record<string, unknown> | null | undefined,
  keys: { httpResponseId: string; assetServiceId?: string; jobHistoryId?: string; workspaceId?: string },
): Record<string, unknown> | null {
  if (!tls || typeof tls !== 'object') return null;
  const str = (key: string): string | undefined => {
    const v = tls[key];
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  const bool = (key: string): boolean => tls[key] === true;
  const fp =
    tls.fingerprint_hash && typeof tls.fingerprint_hash === 'object'
      ? (tls.fingerprint_hash as Record<string, unknown>)
      : {};
  const fpStr = (key: string): string | undefined => {
    const v = fp[key];
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  const arr = (key: string): string[] | undefined => {
    const v = tls[key];
    return Array.isArray(v) && v.every((e) => typeof e === 'string')
      ? (v)
      : undefined;
  };
  return {
    ...keys,
    host: str('host'),
    port: str('port'),
    probeStatus: bool('probe_status'),
    tlsVersion: str('tls_version'),
    cipher: str('cipher'),
    notBefore: normalizeTimestamp(tls.not_before),
    notAfter: normalizeTimestamp(tls.not_after),
    subjectDn: str('subject_dn'),
    subjectCn: str('subject_cn'),
    subjectAn: arr('subject_an'),
    serial: str('serial'),
    issuerDn: str('issuer_dn'),
    issuerCn: str('issuer_cn'),
    issuerOrg: arr('issuer_org'),
    fingerprintMd5: fpStr('md5'),
    fingerprintSha1: fpStr('sha1'),
    fingerprintSha256: fpStr('sha256'),
    wildcardCertificate: bool('wildcard_certificate'),
    tlsConnection: str('tls_connection'),
    sni: str('sni'),
  };
}

/** Columns that live in child facet tables, never in `http_responses`. */
const HTTP_RESPONSE_FACET_KEYS = [
  'tls',
  'tech',
  'a',
  'resolvers',
  'chain_status_codes',
] as const;

/** JPEG or PNG by magic bytes; undefined lets the key's extension decide. */
function imageContentType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return 'image/jpeg';
  }
  if (
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  return undefined;
}

@Injectable()
export class DataAdapterService {
  private readonly logger = new Logger(DataAdapterService.name);

  constructor(
    private readonly dataSource: DataSource,
    private workspaceService: WorkspacesService,
    private storageService: StorageService,
    private readonly eventBridge: EventBridgeService,
    private readonly ipGeolocation: IpGeolocationService,
  ) {}

  /**
   * Asks for the location of freshly written IPs. Best effort, called after
   * the commit and not awaited by the ingest: the enrichment is asynchronous
   * and must never fail or slow down the ingest (a stalled queue must not hold
   * it either). The promise settles on its own and never rejects: an error is
   * only logged here.
   */
  private async requestGeolocation(ips: Iterable<string>): Promise<void> {
    const unique = [...new Set(ips)];
    if (unique.length === 0) return;
    try {
      await this.ipGeolocation.requestLookup(unique);
    } catch (error) {
      this.logger.warn(
        `IP geolocation request failed for ${unique.length} addresses: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Makes the DNS facet rows (`dns_records` + DNS-sourced `ip_observations`)
   * of each asset mirror the `dnsRecords` json just written for it: stale
   * rows are deleted, current ones inserted. Batched per call.
   *
   * @returns The IPs written, for the geolocation request after the commit.
   */
  private async syncDnsFacets(
    manager: EntityManager,
    recordsByAssetId: Map<string, Record<string, string[]> | null>,
    /** Workspace of the assets; the trigger fills it when unknown. */
    workspaceId?: string,
  ): Promise<string[]> {
    const assetIds = [...recordsByAssetId.keys()];
    if (assetIds.length === 0) return [];

    await manager
      .createQueryBuilder()
      .delete()
      .from(DnsRecord)
      .where('"assetId" IN (:...assetIds)', { assetIds })
      .execute();
    await manager
      .createQueryBuilder()
      .delete()
      .from(IpObservation)
      .where('"assetId" IN (:...assetIds)', { assetIds })
      .andWhere(`source IN ('dns_a', 'dns_aaaa')`)
      .execute();

    const dnsRows: ReturnType<typeof toDnsFacetRows>['dnsRows'] = [];
    const ipRows: ReturnType<typeof toDnsFacetRows>['ipRows'] = [];
    const scope = workspaceId ? { workspaceId } : {};
    for (const [assetId, records] of recordsByAssetId) {
      const facets = toDnsFacetRows(assetId, records);
      dnsRows.push(...facets.dnsRows.map((row) => ({ ...row, ...scope })));
      ipRows.push(...facets.ipRows.map((row) => ({ ...row, ...scope })));
    }
    // 4 bind params per row; stay far below Postgres' 65535 cap.
    const BATCH = 5000;
    for (let i = 0; i < dnsRows.length; i += BATCH) {
      await manager
        .createQueryBuilder()
        .insert()
        .into(DnsRecord)
        .values(dnsRows.slice(i, i + BATCH))
        .orIgnore()
        .execute();
    }
    for (let i = 0; i < ipRows.length; i += BATCH) {
      await manager
        .createQueryBuilder()
        .insert()
        .into(IpObservation)
        .values(ipRows.slice(i, i + BATCH))
        .orIgnore()
        .execute();
    }
    return ipRows.map((row) => row.ip);
  }

  public async validateData<T extends object>(
    data: object | object[],
    cls: new () => T,
  ): Promise<boolean> {
    const arr = Array.isArray(data) ? data : [data];

    for (const item of arr) {
      const instance = plainToInstance(cls, item);
      const errors = await validate(instance as object);
      if (errors.length > 0) {
        return false;
      }
    }

    return true;
  }

  public async subdomains({
    data,
    job,
  }: DataAdapterInput<Asset[]>): Promise<void> {
    await this.upsertAssetsByTargetId(
      job.asset.target.id,
      data as Array<{ value: string; dnsRecords: Record<string, string[]> }>,
      undefined,
      { jobHistoryId: job.jobHistory?.id },
    );
  }

  /**
   * Resolve-only DNS ingest for a `host`-input subdomains tool (dnsx). Unlike
   * subdomains(), this does not create assets and it refreshes the job's
   * existing asset (including a non-primary imported host) so a re-resolve
   * updates its DNS records. A clearing entry (`negative: true`, emitted for
   * an authoritative NXDOMAIN) sets dnsRecords to null and removes the DNS
   * facets; a failed/timeout connector job emits nothing and leaves them.
   * known_ip / target_ip observations survive because syncDnsFacets only
   * touches dns_a / dns_aaaa.
   */
  public async resolveKnownHosts({
    data,
    job,
  }: DataAdapterInput<Asset[]>): Promise<void> {
    const entries = Array.isArray(data) ? data : [];
    if (entries.length === 0 || !job.asset?.id) return;
    const normalize = (value: unknown): string =>
      typeof value === 'string'
        ? value.trim().toLowerCase().replace(/\.$/, '')
        : '';
    const wanted = normalize(job.asset.value);
    const entry = entries.find((item) => normalize(item?.value) === wanted);
    if (!entry || !job.asset.id) return;
    const negative = 'negative' in entry && entry.negative === true;
    const records = (entry.dnsRecords ?? {}) as Record<string, string[]>;
    if (!negative && Object.keys(records).length === 0) return;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // Serialize the read-merge-write on the row with the discovery writer,
      // which takes the same lock below; otherwise concurrent merges can drop
      // each other's record types.
      const asset = await queryRunner.manager.findOne(Asset, {
        where: { id: job.asset.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!asset) {
        throw new Error(`Asset ${job.asset.id} not found for DNS resolve`);
      }
      // An authoritative NXDOMAIN clears stale records. Otherwise the primary
      // asset follows the discovery merge policy (a resolve-only answer must
      // not drop record types it did not ask for), while imported non-primary
      // hosts replace their DNS set.
      const nextRecords: Record<string, string[]> | null = negative
        ? null
        : asset.isPrimary
          ? mergeDnsRecords(
              (asset.dnsRecords ?? null) as Record<string, string[]> | null,
              records,
            )
          : records;
      await queryRunner.manager.update(
        Asset,
        { id: asset.id },
        {
          // TypeORM's partial type excludes null; Postgres accepts it.
          dnsRecords: nextRecords as unknown as Record<string, string[]>,
          lastSeenAt: () => 'now()',
        },
      );
      const dnsIps = await this.syncDnsFacets(
        queryRunner.manager,
        new Map([[asset.id, nextRecords]]),
        asset.workspaceId,
      );
      await queryRunner.commitTransaction();
      void this.requestGeolocation(dnsIps);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Upsert a batch of discovered assets under one target.
   *
 * - Deduplicates assets in memory by `value`.
 * - Refreshes the target's primary asset: sets `isPrimary: true` and merges
 *   the records for the apex value (the entry in `assets` whose value matches
 *   the primary asset's value) into its existing `dnsRecords` — never
 *   replaces, so discovered records survive re-syncs; skipped entirely when
 *   the apex is absent from the batch (no NULL clobber).
 * - Batch-inserts the assets with `.orIgnore()` so re-runs are idempotent.
 *   MERGE semantics for `dnsRecords` come from the primary refresh; an
 *   existing non-primary row with `dnsRecords IS NULL` (e.g. its first
 *   resolve failed) gets the incoming records and facets filled in now.
   *
   * @param targetId - Target the assets belong to.
   * @param assets - Discovered assets ({ value, dnsRecords }). Should include
   *   the apex entry so the primary asset refresh can pick up apex records.
   * @param isEnabled - Insert flag; defaults to the workspace config
   *   `isAutoEnableAssetAfterDiscovered`.
   * @param opts - replaceDnsRecords: true makes the primary refresh REPLACE
   *   (not merge) apex dnsRecords and switches the insert from `.orIgnore()`
   *   to `.orUpdate(['dnsRecords'], ['value', 'targetId'])`, so re-syncs
   *   remove records that disappeared upstream. Never overwrites isEnabled.
   *   Omitted → merge + orIgnore (scanner subdomains() path unchanged).
   *   jobHistoryId: the run that found the batch. Stamped on the rows this
   *   call creates only: neither the ignore nor the dnsRecords update touches
   *   an existing row's run.
   * @returns The number of asset rows actually inserted.
   */
  public async upsertAssetsByTargetId(
    targetId: string,
    assets: Array<{ value: string; dnsRecords: Record<string, string[]> }>,
    isEnabled?: boolean,
    opts?: { replaceDnsRecords?: boolean; jobHistoryId?: string },
  ): Promise<number> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Deduplicate data based on value
      const uniqueData = Array.from(
        new Map(assets.map((asset) => [asset.value, asset])).values(),
      );

      // Locate the primary asset so its value can select the apex dnsRecords
      // from the batch (same semantics as the old `job.asset.value` lookup).
      const primaryAsset = await queryRunner.manager
        .createQueryBuilder()
        .select('asset.id', 'id')
        .addSelect('asset.value', 'value')
        .addSelect('asset.dnsRecords', 'dnsRecords')
        .from(Asset, 'asset')
        .where('asset.targetId = :targetId', { targetId })
        .andWhere('asset.isPrimary = true')
        // Same row lock as resolveKnownHosts's primary read: read-merge-write
        // of dnsRecords must be serialized between discovery and DNS resolve.
        .setLock('pessimistic_write')
        .getRawOne<{
          id: string;
          value: string;
          dnsRecords?: Record<string, string[]> | null;
        }>();

      // Refresh the primary asset with the apex records — only when the apex
      // is present in the batch. Merge (not replace) so discovered records
      // survive re-syncs; skipping when the apex is absent avoids clobbering
      // dnsRecords with NULL on re-runs (the isPrimary refresh is only
      // relevant on first creation anyway). With replaceDnsRecords the apex
      // records REPLACE the existing set (stale records disappear).
      // assetId → the dnsRecords json written in this call; its facet rows
      // are re-synced below so they always mirror the json.
      const dnsWrites = new Map<string, Record<string, string[]> | null>();

      if (primaryAsset) {
        const apexRecords = uniqueData.find(
          (asset) => asset.value === primaryAsset.value,
        );
        if (apexRecords) {
          const primaryRecords = opts?.replaceDnsRecords
            ? apexRecords.dnsRecords
            : mergeDnsRecords(
                primaryAsset.dnsRecords,
                apexRecords.dnsRecords,
              );
          await queryRunner.manager
            .createQueryBuilder()
            .update(Asset)
            .where({ id: primaryAsset.id })
            .set({ isPrimary: true, dnsRecords: primaryRecords })
            .execute();
          dnsWrites.set(primaryAsset.id, primaryRecords);
        }
      }

      const workspaceId = await this.workspaceService.getWorkspaceIdByTargetId(
        targetId,
      );
      const workspaceConfigs =
        await this.workspaceService.getWorkspaceConfigValue(workspaceId!);

      // Which values are new to the target, read before the insert: with
      // replaceDnsRecords the insert also RETURNs the rows it updated, so its
      // identifiers cannot tell a new asset from a refreshed one.
      const batchValues = uniqueData.map((asset) => asset.value);
      const existingValues = new Set(
        batchValues.length
          ? (
              await queryRunner.manager
                .createQueryBuilder()
                .select('asset.value', 'value')
                .from(Asset, 'asset')
                .where('asset.targetId = :targetId', { targetId })
                .andWhere('asset.value IN (:...batchValues)', { batchValues })
                .getRawMany<{ value: string }>()
            ).map((row) => row.value)
          : [],
      );

      // Insert Assets. Default: orIgnore (re-runs are idempotent; subdomain
      // rows are only ever created). replaceDnsRecords: orUpdate on
      // (value, targetId) so existing rows' dnsRecords are refreshed while
      // isEnabled (and every other column) stays untouched.
      const insertQb = queryRunner.manager
        .createQueryBuilder()
        .insert()
        .into(Asset)
        .values(
          uniqueData.map((asset) => ({
            value: asset.value,
            dnsRecords: asset.dnsRecords,
            target: { id: targetId },
            // The target's workspace (the trigger fills it if unresolved).
            ...(workspaceId ? { workspaceId } : {}),
            jobHistoryId: opts?.jobHistoryId ?? null,
            isEnabled:
              isEnabled ?? workspaceConfigs.isAutoEnableAssetAfterDiscovered,
          })),
        );
      const insertResult = await (opts?.replaceDnsRecords
        ? insertQb.orUpdate(['dnsRecords'], ['value', 'targetId'])
        : insertQb.orIgnore()
      ).execute();

      // Every host of the batch was just reported: new or already known.
      if (batchValues.length > 0) {
        await queryRunner.manager
          .createQueryBuilder()
          .update(Asset)
          .set({ lastSeenAt: () => 'now()' })
          .where('"targetId" = :targetId', { targetId })
          .andWhere('value IN (:...batchValues)', { batchValues })
          .execute();
      }

      // Resolve ids by value: with orIgnore, RETURNING only yields the rows
      // actually inserted, so `identifiers[i]` does NOT line up with
      // `uniqueData[i]` once any asset already exists.
      const values = uniqueData.map((asset) => asset.value);
      const rows = values.length
        ? await queryRunner.manager
            .createQueryBuilder()
            .select('asset.id', 'id')
            .addSelect('asset.value', 'value')
            .addSelect('asset.dnsRecords', 'dnsRecords')
            .from(Asset, 'asset')
            .where('asset.targetId = :targetId', { targetId })
            .andWhere('asset.value IN (:...values)', { values })
            .getRawMany<{
              id: string;
              value: string;
              dnsRecords?: Record<string, string[]> | null;
            }>()
        : [];
      const idByValue = new Map(rows.map((row) => [row.value, row.id]));
      const existingDnsById = new Map(
        rows.map((row) => [row.id, row.dnsRecords]),
      );
      // Only rows whose json this call wrote: inserted rows, plus every
      // existing row when replaceDnsRecords overwrote them.
      // Skipped (orIgnore) rows leave an undefined identifier.
      const insertedIds = new Set(
        (insertResult.identifiers as Array<{ id?: string } | undefined>)
          .map((identifier) => identifier?.id)
          .filter((id): id is string => !!id),
      );
      const nullDnsFills: Array<{
        id: string;
        records: Record<string, string[]>;
      }> = [];
      for (const asset of uniqueData) {
        const id = idByValue.get(asset.value);
        if (!id || dnsWrites.has(id)) continue;
        if (opts?.replaceDnsRecords || insertedIds.has(id)) {
          dnsWrites.set(id, asset.dnsRecords);
          continue;
        }
        const storedDns = existingDnsById.get(id);
        const unfilled =
          storedDns === null ||
          (storedDns !== undefined && !hasUsableDnsRecords(storedDns));
        if (unfilled && hasUsableDnsRecords(asset.dnsRecords)) {
          // The asset exists but has no usable DNS records yet (a failed
          // first resolve/import, or a Vercel all-empty shape). An empty
          // incoming shape must not mark it filled; the first populated
          // answer fills the records and facets.
          nullDnsFills.push({ id, records: asset.dnsRecords });
          dnsWrites.set(id, asset.dnsRecords);
        }
      }
      for (const fill of nullDnsFills) {
        await queryRunner.manager
          .createQueryBuilder()
          .update(Asset)
          .where({ id: fill.id })
          .set({ dnsRecords: fill.records })
          .execute();
      }
      const dnsIps = await this.syncDnsFacets(queryRunner.manager, dnsWrites, workspaceId ?? undefined);

      await queryRunner.commitTransaction();
      void this.requestGeolocation(dnsIps);

      const discoveredIds = uniqueData
        .filter((asset) => !existingValues.has(asset.value))
        .map((asset) => idByValue.get(asset.value))
        .filter((id): id is string => !!id);
      if (workspaceId && discoveredIds.length > 0) {
        // After the commit: a consumer that reads the ids must find the rows.
        await this.eventBridge.publishSafely(EVENT_CATALOG.asset.discovered, {
          workspaceId,
          outcome: 'success',
          resourceType: 'asset',
          payload: {
            targetId,
            ...(opts?.jobHistoryId ? { jobHistoryId: opts.jobHistoryId } : {}),
            assetIds: discoveredIds,
          } satisfies AssetDiscoveredPayload,
        });
      }

      return insertedIds.size;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * HTTP probe ingest: one slim `http_responses` row plus fan-out into the
   * facet child tables (tls_certificates, http_response_technologies,
   * ip_observations, http_status_codes) inside the same transaction.
   * The gRPC/REST payload shape is unchanged — the split happens here.
   */
  public async httpResponses({
    data,
    job,
  }: DataAdapterInput<HttpResponse>): Promise<void> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    /** IPs written to ip_observations, for the geolocation request after the commit. */
    const observedIps: string[] = [];

    try {
      const assetServiceId = job.assetService?.id;
      const jobHistoryId = job.jobHistory.id;
      // Tenant scope of the service, when the job loaded it; otherwise the
      // asq_fill_scope triggers copy it from the parent rows.
      const scope = job.assetService?.workspaceId
        ? { workspaceId: job.assetService.workspaceId }
        : {};

      if (data.failed && job.assetServiceId) {
        await queryRunner.manager
          .createQueryBuilder()
          .update(AssetService)
          .set({ isErrorPage: true })
          .where({ id: job.assetServiceId })
          .execute();
      }

      const { id: _ignored, ...rest } = data as unknown as Record<
        string,
        string | number | boolean | object | null | undefined
      >;
      void _ignored;
      for (const key of HTTP_RESPONSE_FACET_KEYS) delete rest[key];
      const saved = await queryRunner.manager.getRepository(HttpResponse).save({
        ...rest,
        ...scope,
        assetServiceId,
        jobHistoryId,
      });
      const httpResponseId = saved.id;

      // The service now points at its newest response (unless a probe that
      // ran later already landed), and counts as seen.
      if (assetServiceId) {
        await queryRunner.manager
          .createQueryBuilder()
          .update(AssetService)
          .set({ latestHttpResponseId: httpResponseId, lastSeenAt: () => 'now()' })
          .where('id = :assetServiceId', { assetServiceId })
          .andWhere(
            `NOT EXISTS (SELECT 1 FROM http_responses cur, http_responses fresh
                          WHERE cur.id = "latestHttpResponseId" AND fresh.id = :httpResponseId
                            AND cur."createdAt" > fresh."createdAt")`,
            { httpResponseId },
          )
          .execute();
      }

      const tasks: Promise<unknown>[] = [];

      const tlsRow = toTlsCertificateRow(
        data.tls,
        { httpResponseId, assetServiceId, jobHistoryId, ...scope },
      );
      if (tlsRow) {
        tasks.push(
          queryRunner.manager
            .createQueryBuilder()
            .insert()
            .into(TlsCertificate)
            .values(tlsRow)
            .orUpdate({
              conflict_target: ['httpResponseId'],
              overwrite: Object.keys(tlsRow).filter(
                (k) => k !== 'httpResponseId',
              ),
            })
            .execute(),
        );
      }

      const techRows = Array.isArray(data.tech)
        ? data.tech
            .map((t) =>
              typeof t === 'string'
                ? splitTechString(t)
                : null,
            )
            .filter(
              (t): t is { name: string; version: string | null } => t !== null,
            )
            .map((t) => ({
              name: t.name,
              version: t.version ?? undefined,
              httpResponseId,
              assetServiceId,
              ...scope,
            }))
        : [];
      if (techRows.length > 0) {
        tasks.push(
          queryRunner.manager
            .createQueryBuilder()
            .insert()
            .into(HttpResponseTechnology)
            .values(techRows)
            .orIgnore()
            .execute(),
        );
      }

      const ipRows: Array<{
        ip: string;
        source: 'httpx_a' | 'resolver';
        httpResponseId: string;
        assetServiceId?: string;
        jobHistoryId: string;
        workspaceId?: string;
      }> = [];
      for (const ip of Array.isArray(data.a) ? data.a : []) {
        if (typeof ip === 'string' && ip !== '' && isIP(ip) !== 0) {
          ipRows.push({
            ip,
            source: 'httpx_a',
            httpResponseId,
            assetServiceId,
            jobHistoryId,
            ...scope,
          });
        }
      }
      for (const ip of Array.isArray(data.resolvers) ? data.resolvers : []) {
        if (typeof ip === 'string' && ip !== '' && isIP(ip) !== 0) {
          ipRows.push({
            ip,
            source: 'resolver',
            httpResponseId,
            assetServiceId,
            jobHistoryId,
            ...scope,
          });
        }
      }
      observedIps.push(...ipRows.map((row) => row.ip));
      if (ipRows.length > 0) {
        tasks.push(
          queryRunner.manager
            .createQueryBuilder()
            .insert()
            .into(IpObservation)
            .values(ipRows)
            .orIgnore()
            .execute(),
        );
      }

      const statusRows: Array<{
        statusCode: number;
        isPrimary: boolean;
        chainIndex?: number;
        httpResponseId: string;
        assetServiceId?: string;
        workspaceId?: string;
      }> = [];
      if (
        typeof data.status_code === 'number' &&
        Number.isInteger(data.status_code)
      ) {
        statusRows.push({
          statusCode: data.status_code,
          isPrimary: true,
          chainIndex: undefined,
          httpResponseId,
          assetServiceId,
          ...scope,
        });
      }
      const chain = Array.isArray(data.chain_status_codes)
        ? data.chain_status_codes
        : [];
      chain.forEach((code, i) => {
        const n = typeof code === 'number' ? code : parseInt(String(code), 10);
        if (Number.isInteger(n)) {
          statusRows.push({
            statusCode: n,
            isPrimary: false,
            chainIndex: i,
            httpResponseId,
            assetServiceId,
            ...scope,
          });
        }
      });
      if (statusRows.length > 0) {
        tasks.push(
          queryRunner.manager
            .createQueryBuilder()
            .insert()
            .into(HttpStatusCode)
            .values(statusRows)
            .orIgnore()
            .execute(),
        );
      }

      await Promise.all(tasks);
      await queryRunner.commitTransaction();
      void this.requestGeolocation(observedIps);

      return;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * URL discovery data normalization: one row per unique URL, attached to the
   * job's AssetService and JobHistory. Deduped in-app (Set) and DB-level
   * (unique constraint + orIgnore) so worker retries / workflow re-runs are
   * idempotent. A job that ran on a whole host (a tool taking `host`) has no
   * service: each URL goes to the host's service it belongs to (see
   * serviceForUrl).
   */
  public async urlDiscovery({
    data,
    job,
  }: DataAdapterInput<DiscoveredUrl[]>): Promise<void> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const hostServices = job.assetServiceId
        ? []
        : await queryRunner.manager
            .getRepository(AssetService)
            .find({ where: { assetId: job.asset?.id }, select: { id: true, port: true } });
      const ownerOf = (url: string): string | undefined =>
        job.assetServiceId ??
        serviceForUrl(url, job.asset?.value ?? '', hostServices);
      if (!job.assetServiceId && hostServices.length === 0) {
        this.logger.warn(
          `urlDiscovery: job ${job.id} has no service to attach URLs to — skipping`,
        );
        await queryRunner.commitTransaction();
        return;
      }

      const MAX_URL_LENGTH = 2048;
      const raw = (data ?? [])
        .map((d) => d?.url?.trim())
        .filter((u): u is string => !!u);
      const tooLong = raw.filter((u) => u.length > MAX_URL_LENGTH);
      if (tooLong.length > 0) {
        this.logger.warn(
          `urlDiscovery: dropped ${tooLong.length} url(s) longer than ${MAX_URL_LENGTH} chars for job ${job.id}`,
        );
      }
      const urls = [...new Set(raw.filter((u) => u.length <= MAX_URL_LENGTH))];

      if (urls.length > 0) {
        // A single INSERT would exceed PostgreSQL's 65535 bind-parameter cap
        // (3 params per row → ~21k rows), so insert in bounded chunks inside
        // the same transaction.
        const INSERT_BATCH_SIZE = 5000;
        for (let i = 0; i < urls.length; i += INSERT_BATCH_SIZE) {
          const batch = urls.slice(i, i + INSERT_BATCH_SIZE);
          await queryRunner.manager
            .createQueryBuilder()
            .insert()
            .into(DiscoveredUrl)
            .values(
              batch.map((url) => ({
                url,
                assetServiceId: ownerOf(url),
                jobHistoryId: job.jobHistory.id,
              })),
            )
            .orIgnore()
            .execute();
        }
      }

      await queryRunner.commitTransaction();
      return;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   *
   * @param param0
   * @returns
   */
  public async portsScanner({
    data,
    job,
  }: DataAdapterInput<number[]>): Promise<void> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    // Filter out NaN values from the port array
    // Deduplicate ports
    const uniquePorts = [...new Set(data.filter((port) => !isNaN(port)))];

    try {
      // Insert ports data
      await queryRunner.manager
        .createQueryBuilder()
        .insert()
        .into(Port)
        .values({
          ports: uniquePorts,
          assetId: job.asset.id,
          jobHistoryId: job.jobHistory.id,
        })
        .execute();

      // Insert asset services data
      if (uniquePorts && uniquePorts.length > 0) {
        const seenAt = new Date();
        const assetServices = uniquePorts.map((port) => ({
          value: `${job.asset.value}:${port}`,
          port: port,
          assetId: job.asset.id,
          // Tenant scope of the host; the asq_fill_scope trigger fills it
          // when the job's asset was loaded without these columns.
          ...(job.asset.workspaceId ? { workspaceId: job.asset.workspaceId } : {}),
          ...(job.asset.targetId ? { targetId: job.asset.targetId } : {}),
          lastSeenAt: seenAt,
          // Kept on conflict: the upsert only overwrites `value` and
          // `lastSeenAt`, so a service keeps the run that first found it.
          jobHistoryId: job.jobHistory.id,
        }));

        await queryRunner.manager
          .createQueryBuilder()
          .insert()
          .into(AssetService)
          .values(assetServices)
          .orUpdate({
            conflict_target: ['assetId', 'port'],
            overwrite: ['value', 'lastSeenAt'],
          })
          .execute();
      }

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }

    return;
  }

  /**
   * Vulnerability ingest of one scan job. New findings are inserted with
   * their lifecycle (new, SLA deadline, scan scope); findings the scan reports
   * again are refreshed and moved along new → active, resurfaced → active and
   * fixed → resurfaced (see {@link rescanConflictClause}). Every new finding
   * and every transition writes a timeline event; truly new findings publish
   * `vulnerability.detected`, reopened ones `vulnerability.resurfaced`.
   */
  public async vulnerabilities({
    data,
    job,
  }: DataAdapterInput<Vulnerability[]>): Promise<void> {
    if (data.length === 0) {
      return;
    }

    const workspaceId = await this.resolveJobWorkspaceId(job);
    const settings = workspaceId
      ? await loadVulnerabilitySettings(this.dataSource, workspaceId)
      : resolveVulnerabilitySettings(undefined);
    const scopeKey = scanScopeKey(job);
    const runId = job.jobHistory?.id ?? null;
    const projectId = job.jobHistory?.projectId;

    // Filled inside the transaction, published once it committed.
    const newRows: Vulnerability[] = [];
    const resurfacedRows: Vulnerability[] = [];
    let dedupedCount = 0;

    await this.dataSource.transaction(async (manager) => {
      const now = new Date();
      const isRepositoryAsset =
        job.asset.target?.type === TargetType.GIT_ORG;
      const values = data.map((vuln) => {
        const fingerprint = vulnerabilityFingerprint({
          name: vuln.name,
          assetId: job.asset.id,
          toolId: job.tool.id,
          isRepositoryAsset,
          sourceFingerprint: vuln.fingerprint,
        });
        const vulnValues = { ...vuln } as unknown as Record<string, string | number | boolean | object | null>;
        delete vulnValues.id;
        // The lifecycle and review state belong to the platform, never to
        // what a connector reports.
        for (const field of LIFECYCLE_FIELDS) delete vulnValues[field];
        const severity =
          typeof vulnValues.severity === 'string'
            ? (vulnValues.severity.toLowerCase() as Severity)
            : Severity.INFO;
        return {
          ...vulnValues,
          ...normalizeCodeFields(vulnValues),
          severity,
          fingerprint,
          assetId: job.asset.id,
          toolId: job.tool.id,
          // Tenant scope (the trigger fills it when unresolved); never
          // overwritten on conflict (not in RESCAN_OVERWRITE_COLUMNS).
          ...(workspaceId ? { workspaceId } : {}),
          asset: { id: job.asset.id },
          jobHistory: { id: job.jobHistory.id },
          tool: { id: job.tool.id },
          publicationDate: normalizeTimestamp(vulnValues.publicationDate),
          modificationDate: normalizeTimestamp(vulnValues.modificationDate),
          firstDetectedDate: now,
          lastSeenDate: now,
          lastSeenJobHistoryId: runId,
          scanScopeKey: scopeKey,
          detectionStatus: VulnerabilityDetectionStatus.NEW,
          timesDetected: 1,
          missedScans: 0,
          resurfacedCount: 0,
          reviewStatus: VulnerabilityReviewStatus.APPROVED,
          discoveredBy: VulnerabilityDiscoveredBy.TOOL,
          dueAt: computeDueAt(severity, now, settings),
        };
      });

      // Deduplicate based on fingerprint
      const uniqueValues = Array.from(
        new Map(values.map((v) => [v.fingerprint, v])).values(),
      );
      dedupedCount = uniqueValues.length;

      // Pre-check: load the stored rows for the fingerprints about to be
      // upserted, to tell new findings from re-detections (and transitions),
      // and to reuse their enrichment values below.
      const existingRows: Array<Record<string, unknown>> = await manager
        .createQueryBuilder()
        .select('v.fingerprint', 'fingerprint')
        .addSelect(
          RESCAN_PRESERVE_COLUMNS.map((column) => `v.${column} AS ${column}`),
        )
        .addSelect('v.detectionStatus', 'detectionStatus')
        .from(Vulnerability, 'v')
        .where('v.fingerprint IN (:...fingerprints)', {
          fingerprints: uniqueValues.map((v) => v.fingerprint),
        })
        .getRawMany();

      const existingByFingerprint = new Map<string, Record<string, unknown>>(
        existingRows.map((row) => [row.fingerprint as string, row]),
      );

      // A finding that omits a field inserts NULL, and EXCLUDED would then
      // erase the stored value on conflict — keep the old value instead.
      for (const value of uniqueValues) {
        const previous = existingByFingerprint.get(value.fingerprint);
        if (!previous) continue;
        const incoming = value as unknown as Record<string, unknown>;
        for (const column of RESCAN_PRESERVE_COLUMNS) {
          if (incoming[column] === undefined || incoming[column] === null) {
            incoming[column] = previous[column];
          }
        }
      }

      // Chunk the upsert so no single statement exceeds Postgres' 65535
      // parameter ceiling — see VULNERABILITY_INSERT_CHUNK_SIZE.
      const conflictClause = rescanConflictClause(
        settings.slaRestartOnResurface,
      );
      const upserted: Vulnerability[] = [];
      for (
        let offset = 0;
        offset < uniqueValues.length;
        offset += VULNERABILITY_INSERT_CHUNK_SIZE
      ) {
        const chunk = uniqueValues.slice(
          offset,
          offset + VULNERABILITY_INSERT_CHUNK_SIZE,
        );
        const result = await manager
          .createQueryBuilder()
          .insert()
          .into(Vulnerability)
          .values(chunk)
          .onConflict(conflictClause)
          .returning('*')
          .execute();
        upserted.push(...((result.raw as Vulnerability[] | undefined) ?? []));
      }

      // Timeline + provenance: a DETECTED event and a tool source for every
      // new finding, a STATUS_CHANGED event for every transition.
      const events: Array<Partial<VulnerabilityEvent>> = [];
      const sources: Array<Partial<VulnerabilitySource>> = [];
      for (const row of upserted) {
        const previous = row.fingerprint
          ? existingByFingerprint.get(row.fingerprint)
          : undefined;
        if (!previous) {
          if (row.severity) newRows.push(row);
          sources.push({
            vulnerabilityId: row.id,
            kind: VulnerabilitySourceKind.TOOL,
            toolId: job.tool.id ?? null,
            jobHistoryId: runId,
          });
          if (workspaceId) {
            events.push({
              vulnerabilityId: row.id,
              workspaceId,
              type: VulnerabilityEventType.DETECTED,
              toStatus: row.detectionStatus ?? VulnerabilityDetectionStatus.NEW,
              jobHistoryId: runId,
              data: { jobId: job.id, toolId: job.tool.id ?? null },
              occurredAt: now,
            });
          }
          continue;
        }
        const from = previous.detectionStatus as string | undefined;
        if (!from || !row.detectionStatus || from === (row.detectionStatus as string)) {
          continue;
        }
        if (row.detectionStatus === VulnerabilityDetectionStatus.RESURFACED) {
          resurfacedRows.push(row);
        }
        if (workspaceId) {
          events.push({
            vulnerabilityId: row.id,
            workspaceId,
            type: VulnerabilityEventType.STATUS_CHANGED,
            fromStatus: from,
            toStatus: row.detectionStatus,
            jobHistoryId: runId,
            data: { jobId: job.id, reason: 'detected_by_scan' },
            occurredAt: now,
          });
        }
      }
      await insertInChunks(manager, VulnerabilitySource, sources);
      await insertInChunks(manager, VulnerabilityEvent, events);

      // Provenance for project runs: one row per (project, vulnerability),
      // first/last run that reported it. RETURNING yields inserted AND
      // updated rows, so a re-found vulnerability refreshes its last sighting.
      // timesSeen counts runs, not reports: a second job of the same run that
      // reports it again finds lastSeen already pointing at this run.
      if (projectId && upserted.length > 0) {
        await manager.query(
          `INSERT INTO "project_vulnerabilities"
                  ("projectId", "vulnerabilityId", "firstSeenJobHistoryId", "lastSeenJobHistoryId", "firstSeenAt", "lastSeenAt", "timesSeen")
           SELECT $1, v.id, $2, $2, now(), now(), 1
             FROM unnest($3::uuid[]) AS v(id)
           ON CONFLICT ("projectId", "vulnerabilityId") DO UPDATE
              SET "timesSeen" = "project_vulnerabilities"."timesSeen"
                    + CASE WHEN "project_vulnerabilities"."lastSeenJobHistoryId" IS DISTINCT FROM EXCLUDED."lastSeenJobHistoryId" THEN 1 ELSE 0 END,
                  "lastSeenJobHistoryId" = EXCLUDED."lastSeenJobHistoryId",
                  "lastSeenAt" = EXCLUDED."lastSeenAt",
                  "updatedAt" = now()`,
          [projectId, job.jobHistory.id, upserted.map((vuln) => vuln.id)],
        );
      }
    });

    if (newRows.length === 0 && resurfacedRows.length === 0) {
      this.logger.log(
        `No new vulns to alert for job ${job.id} (${dedupedCount} total deduped)`,
      );
      return;
    }
    if (!workspaceId) {
      this.logger.warn(
        `No workspace resolved for job ${job.id}, skipping the event`,
      );
      return;
    }

    // Report the FINDINGS, not a notification decision: who is told about
    // them, how they are counted and ranked, and in what wording all belong
    // to the consumers. The asset identity travels as payload because a
    // consumer cannot re-derive it from the workspace alone.
    //
    // One event for the whole batch, not one per vulnerability: a scan that
    // finds 200 issues must not push 200 notifications.
    const payloadOf = (rows: Vulnerability[]): VulnerabilityDetectedPayload => ({
      jobId: job.id,
      targetId: job.asset.target.id,
      assetId: job.asset.id,
      assetValue: job.asset.value,
      ...(projectId ? { projectId } : {}),
      vulnerabilities: rows.map(toDetectedVulnerability),
    });
    if (newRows.length > 0) {
      this.logger.log(
        `Publishing vulnerability.detected for ${newRows.length} vulns in workspace ${workspaceId}`,
      );
      await this.eventBridge.publishSafely(EVENT_CATALOG.vulnerability.detected, {
        workspaceId,
        outcome: 'success',
        resourceType: 'vulnerability',
        payload: payloadOf(newRows),
      });
    }
    if (resurfacedRows.length > 0) {
      this.logger.log(
        `Publishing vulnerability.resurfaced for ${resurfacedRows.length} vulns in workspace ${workspaceId}`,
      );
      await this.eventBridge.publishSafely(
        EVENT_CATALOG.vulnerability.resurfaced,
        {
          workspaceId,
          outcome: 'success',
          resourceType: 'vulnerability',
          payload: payloadOf(resurfacedRows),
        },
      );
    }
  }

  /**
   * The workspace a job writes into: the target's own column when the
   * relation is loaded, else a lookup by target id.
   */
  private async resolveJobWorkspaceId(job: Job): Promise<string | null> {
    const target = job.asset?.target;
    if (target?.workspaceId) return target.workspaceId;
    if (!target?.id) return null;
    return this.workspaceService.getWorkspaceIdByTargetId(target.id);
  }

  public async screenshot({
    data,
    job,
  }: DataAdapterInput<ScreenshotPayload>): Promise<void> {
    if (!data.screenshot || !data.url) {
      return;
    }

    const buffer = Buffer.from(data.screenshot, 'base64');
    // The key stays `<md5>.png` (stored screenshotPath values point at it),
    // but the bytes are JPEG from the screenshot connector.
    const { path } = await this.storageService.uploadFile(
      `${crypto.createHash('md5').update(job.asset.value).digest('hex')}.png`,
      buffer,
      'screenshot',
      imageContentType(buffer),
    );
    if (path) {
      await this.dataSource
        .createQueryBuilder()
        .update(AssetService)
        .set({ screenshotPath: path })
        .where({ id: job.assetServiceId })
        .execute();
    }

    return;
  }

  /**
   * Sync data based on tool category
   * @param payload Data to sync
   * @returns
   */
  public async syncData({
    job,
    data,
  }: DataAdapterInput<JobDataResultType>): Promise<void> {
    try {
      // The payload's shape is trusted from the job's category: each handler
      // casts to what its tool produces (only SCREENSHOT is validated).
      type SyncFunctionConfig = {
        handler: (input: DataAdapterInput<unknown>) => Promise<void | InsertResult>;
        validationClass?: new () => object;
      };

      // Map of tool categories to their corresponding sync functions and validation classes
      const syncFunctions: Partial<Record<ToolCategory, SyncFunctionConfig>> = {
        [ToolCategory.PORTS_SCANNER]: {
          handler: (input) =>
            this.portsScanner(input as DataAdapterInput<number[]>),
        },
        [ToolCategory.SUBDOMAINS]: {
          handler: (input) => this.subdomains(input as DataAdapterInput<Asset[]>),
          // validationClass: Asset,
        },
        [ToolCategory.HTTP_PROBE]: {
          handler: (input) =>
            this.httpResponses(input as DataAdapterInput<HttpResponse>),
          // validationClass: HttpResponse, // no validate for now
        },
        [ToolCategory.VULNERABILITIES]: {
          handler: (input) =>
            this.vulnerabilities(input as DataAdapterInput<Vulnerability[]>),
          // validationClass: Vulnerability,
        },
        [ToolCategory.SCREENSHOT]: {
          handler: (input) =>
            this.screenshot(input as DataAdapterInput<ScreenshotPayload>),
          validationClass: ScreenshotPayload,
        },
        [ToolCategory.URL_DISCOVERY]: {
          handler: (input) =>
            this.urlDiscovery(input as DataAdapterInput<DiscoveredUrl[]>),
        },
      };

      // Get the appropriate sync function based on category
      if (!job.category) {
        throw new Error('Job category is undefined');
      }

      const syncFunction = isResolveOnlySubdomainsJob(job)
          ? {
              handler: (input: DataAdapterInput<unknown>) =>
                this.resolveKnownHosts(
                  input as unknown as DataAdapterInput<Asset[]>,
                ),
            }
          : syncFunctions[job.category];

      // Check if we have a function for this category
      if (!syncFunction) {
        throw new Error(`Unsupported tool category: ${job.category}`);
      }

      // Validate data before syncing
      if (syncFunction.validationClass && data !== undefined) {
        const isValid = await this.validateData(
          data,
          syncFunction.validationClass,
        );
        if (!isValid) {
          throw new Error(
            `Data validation failed for category: ${job.category}`,
          );
        }
      }

      // Call the appropriate sync function with proper type assertion
      const typedData = { job, data } as unknown as DataAdapterInput<unknown>;
      await syncFunction.handler(typedData);

      return;
    } catch (error) {
      this.logger.error(
        `syncData failed for job ${job.id} (category: ${job.category}):`,
        error instanceof Error ? error.message : error,
      );
      throw error;
    }
  }
}
