import { NotFoundError } from '@/common/errors/domain.errors';
import { IssueCommentType, JobStatus, ToolCategory } from '@/common/enums/enum';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { withStatementTimeout } from '@/common/utils/statement-timeout';
import {
  approvedVulnerabilityCondition,
  potentialVulnerabilityCondition,
} from '@/modules/vulnerabilities/open-vulnerability';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, type QueryRunner } from 'typeorm';
import {
  type AssetHistoryInput,
  buildAssetHistory,
  type FindingEventRow,
  type FindingRow,
  type HttpProbeRow,
  isInfoFinding,
  type IssueCommentRow,
  type IssueRow,
  type PortScanRow,
} from './asset-history';
import type { GetAssetHistoryQueryDto } from './dto/asset-history.dto';
import { retentionDays } from './http-response-retention.cron';

/** Newest probes and port scans read per host; older ones are left out. */
export const HISTORY_PROBE_LIMIT = 5_000;
export const HISTORY_PORT_SCAN_LIMIT = 2_000;

/** Leaves out potential findings, like the activity feed: they come from a
 *  version alone and most close without a fix. */
const confirmedFinding = `${approvedVulnerabilityCondition('v')} AND NOT ${potentialVulnerabilityCondition('v')}`;

/**
 * The timeline of one host, derived on each request from what scans already
 * stored (nothing is written for it). Every query is bound to one asset.
 */
@Injectable()
export class AssetHistoryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  /** @param assetId - An `assets.id` (a host), not a service. */
  async history(assetId: string, workspaceId: string, query: GetAssetHistoryQueryDto) {
    const input = await withStatementTimeout(this.dataSource, (runner) =>
      this.load(runner, assetId, workspaceId),
    );
    const events = buildAssetHistory(input).filter(
      (event) =>
        (!query.category || event.category === query.category) &&
        (query.includeInfo || !isInfoFinding(event)),
    );
    const limit = Number(query.limit);
    const offset = (Number(query.page) - 1) * limit;
    return getManyResponse({
      query,
      data: events.slice(offset, offset + limit),
      total: events.length,
    });
  }

  /** One statement after the other: they share the runner's connection. `timestamp`
   *  columns hold UTC (pg-utc-timestamps.ts), whatever the zone of the session. */
  private async load(
    runner: QueryRunner,
    assetId: string,
    workspaceId: string,
  ): Promise<AssetHistoryInput> {
    const q = <T>(sql: string, params: unknown[] = [assetId]) =>
      runner.query(sql, params) as Promise<T[]>;

    const [asset] = await q<AssetHistoryInput['asset']>(
      `SELECT a.id, a."createdAt" AT TIME ZONE 'UTC' AS "createdAt"
         FROM assets a JOIN targets t ON t.id = a."targetId"
        WHERE a.id = $1::uuid AND t."workspaceId" = $2`,
      [assetId, workspaceId],
    );
    if (!asset) throw new NotFoundError('Asset not found');

    const services = await q<AssetHistoryInput['services'][number]>(
      `SELECT id, port, "createdAt" AT TIME ZONE 'UTC' AS "createdAt"
         FROM asset_services WHERE "assetId" = $1::uuid`,
    );
    // Two scans are comparable when the same workflow ran the same tools with
    // the same config. Jobs are pruned after a while, then the workflow decides.
    const portScans = await q<PortScanRow>(
      `SELECT p.id, p."createdAt" AT TIME ZONE 'UTC' AS at, p."jobHistoryId" AS "runId", p.ports,
              COALESCE(jh."workflowId"::text, jh."jobHistoryName") AS scope,
              (SELECT string_agg(md5(concat_ws('|', j."toolId", j.config, j."configProfileId", j.inputs)), ',' ORDER BY j."toolId", j.id)
                 FROM jobs j
                WHERE j."jobHistoryId" = jh.id AND j."assetId" = $1::uuid
                  AND j.category = '${ToolCategory.PORTS_SCANNER}'
                  AND j.status = '${JobStatus.COMPLETED}') AS "jobsKey",
              -- Ports are stored before the job completes. A pruned job (no row) had completed.
              EXISTS (SELECT 1 FROM jobs j
                       WHERE j."jobHistoryId" = jh.id AND j."assetId" = $1::uuid
                         AND j.category = '${ToolCategory.PORTS_SCANNER}'
                      HAVING count(*) > 0
                         AND (bool_or(j.status IN ('${JobStatus.PENDING}', '${JobStatus.IN_PROGRESS}', '${JobStatus.CANCELLED}'))
                              OR NOT bool_or(j.status = '${JobStatus.COMPLETED}'))) AS incomplete
         FROM (SELECT * FROM ports WHERE "assetId" = $1::text
                ORDER BY "createdAt" DESC LIMIT ${HISTORY_PORT_SCAN_LIMIT}) p
         LEFT JOIN job_histories jh ON jh.id = p."jobHistoryId"`,
    );
    const probes = await q<HttpProbeRow>(
      `WITH probe AS (
         SELECT h.id, h."createdAt", h."jobHistoryId", s.id AS "serviceId", s.port,
                h.failed, h.status_code, h.title, h.webserver
           FROM asset_services s JOIN http_responses h ON h."assetServiceId" = s.id
          WHERE s."assetId" = $1::uuid
          ORDER BY h."createdAt" DESC LIMIT ${HISTORY_PROBE_LIMIT}
       ), tech AS (
         SELECT t."httpResponseId", json_agg(json_build_object('name', t.name, 'version', t.version)) AS list
           FROM http_response_technologies t WHERE t."httpResponseId" IN (SELECT id FROM probe)
          GROUP BY t."httpResponseId"
       ), ip AS (
         SELECT i."httpResponseId", array_agg(DISTINCT host(i.ip)) AS list
           FROM ip_observations i
          WHERE i."httpResponseId" IN (SELECT id FROM probe) AND i.source = 'httpx_a'
          GROUP BY i."httpResponseId"
       )
       SELECT p.id, p."createdAt" AT TIME ZONE 'UTC' AS at, p."jobHistoryId" AS "runId",
              p."serviceId", p.port, p.failed, p.status_code AS "statusCode", p.title, p.webserver,
              COALESCE(tech.list, '[]'::json) AS technologies,
              COALESCE(ip.list, '{}') AS ips,
              CASE WHEN c.id IS NULL THEN NULL ELSE json_build_object(
                'fingerprint', COALESCE(c."fingerprintSha256", c."fingerprintSha1", c.serial),
                'issuer', COALESCE(c."issuerOrg" ->> 0, c."issuerCn"),
                'commonName', c."subjectCn",
                'notAfter', c."notAfter") END AS certificate
         FROM probe p
         LEFT JOIN tech ON tech."httpResponseId" = p.id
         LEFT JOIN ip ON ip."httpResponseId" = p.id
         LEFT JOIN tls_certificates c ON c."httpResponseId" = p.id`,
    );
    const findings = await q<FindingRow>(
      `SELECT v.id, v.name, v.severity, v."cveId" AS "cveIds", v.ports, v."fixedAt",
              COALESCE(v."firstDetectedDate", v."createdAt" AT TIME ZONE 'UTC') AS "foundAt"
         FROM vulnerabilities v
        WHERE v."assetId" = $1::uuid AND ${confirmedFinding}`,
    );
    const findingEvents = await q<FindingEventRow>(
      `SELECT e.id, e."vulnerabilityId", e.type, e."toStatus", e."occurredAt" AS at
         FROM vulnerability_events e JOIN vulnerabilities v ON v.id = e."vulnerabilityId"
        WHERE v."assetId" = $1::uuid AND ${confirmedFinding}`,
    );
    const issues = await q<IssueRow>(
      `SELECT i.id, i.no, i.title, i."createdAt" AT TIME ZONE 'UTC' AS "createdAt",
              MIN(l."createdAt") AT TIME ZONE 'UTC' AS "linkedAt"
         FROM issues i JOIN issue_links l ON l."issueId" = i.id
        WHERE i."workspaceId" = $2
          AND ((l."resourceType" = 'asset' AND l."resourceId" = $1::uuid)
            OR (l."resourceType" = 'vulnerability' AND l."resourceId" IN (
                  SELECT v.id FROM vulnerabilities v WHERE v."assetId" = $1::uuid)))
        GROUP BY i.id`,
      [asset.id, workspaceId],
    );
    const issueComments = issues.length
      ? await q<IssueCommentRow>(
          `SELECT id, "issueId", content, "createdAt" AT TIME ZONE 'UTC' AS at FROM comments
            WHERE "issueId" = ANY($1::uuid[]) AND type <> '${IssueCommentType.CONTENT}'
              AND "deletedAt" IS NULL`,
          [issues.map((issue) => issue.id)],
        )
      : [];

    return {
      asset,
      services,
      portScans,
      portScansTruncated: portScans.length >= HISTORY_PORT_SCAN_LIMIT,
      // The certificate comes as json, so its date is still text.
      probes: probes.map((probe) => ({
        ...probe,
        certificate: probe.certificate && {
          ...probe.certificate,
          notAfter: probe.certificate.notAfter ? new Date(probe.certificate.notAfter) : null,
        },
      })),
      probesSince: this.probesSince(probes),
      findings,
      findingEvents,
      issues,
      issueComments,
    };
  }

  /** From when on every probe of the host is loaded; null when that is all of them. */
  private probesSince(probes: HttpProbeRow[]): Date | null {
    const days = retentionDays(this.config.get<string>('HTTP_RESPONSE_RETENTION_DAYS'));
    const kept = days === null ? 0 : Date.now() - days * 86_400_000;
    const read =
      probes.length < HISTORY_PROBE_LIMIT
        ? 0
        : probes.reduce((min, probe) => Math.min(min, probe.at.getTime()), Infinity);
    const since = Math.max(kept, read);
    return since > 0 ? new Date(since) : null;
  }
}
