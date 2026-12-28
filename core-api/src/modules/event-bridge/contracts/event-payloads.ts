import type { RunOutcome, Severity } from '@/common/enums/enum';
import type { EventName } from './event-catalog';
import type { ConsumedEvent } from './event-envelope';

/**
 * Payload contracts for the events producers publish with a domain payload.
 *
 * A payload carries FACTS — the records the producer already holds, untrimmed
 * and unsummarised. Counting, ranking, filtering and wording are the sinks'
 * business (`notifications`, `integrations`), so one producer change never has
 * to anticipate how each channel will present it, and a new channel never needs
 * a producer change.
 *
 * Producers type their payload with `satisfies`, sinks read it with
 * {@link readPayload}: both ends compile against the same shape.
 */

/** One vulnerability found by a scan, as stored. */
export interface DetectedVulnerability {
  id: string;
  name: string;
  severity: Severity;
  synopsis?: string;
  cvssScore?: number;
  cvssMetric?: string;
  epssScore?: number;
  cveId?: string[];
  cweId?: string[];
  tags?: string[];
  host?: string;
  ipAddress?: string;
  ports?: string[];
  affectedUrl?: string;
}

/** `vulnerability.detected` — every NEW vulnerability one job produced. */
export interface VulnerabilityDetectedPayload {
  /** Scan job that found them; absent when a person approved an AI proposal. */
  jobId?: string;
  targetId: string;
  assetId: string;
  assetValue: string;
  /** Project whose run found them; absent for runs outside a project. */
  projectId?: string;
  vulnerabilities: DetectedVulnerability[];
}

/**
 * `vulnerability.fixed` — findings a covering scan (or a verified retest) no
 * longer reports. One event per scan job, not per finding.
 */
export interface VulnerabilityFixedPayload {
  vulnerabilityIds: string[];
  /** Scan job / run that verified the fix; absent for a manual close. */
  jobId?: string;
  jobHistoryId?: string;
  assetId?: string;
  targetId?: string;
}

/**
 * `vulnerability.potential.detected` — findings raised because a detected
 * version is in an affected range, not because a scanner confirmed them. One
 * event per check and workspace; rules for confirmed findings ignore it.
 */
export interface VulnerabilityPotentialDetectedPayload {
  count: number;
  assetCount: number;
  /** Only when all of them are on one asset. */
  assetId?: string;
  assetValue?: string;
  targetId?: string;
  /** At most 500; `count` is the real number. */
  vulnerabilityIds: string[];
}

/** `vulnerability.kev.added` — CVEs of the workspace's open findings that joined CISA KEV. */
export interface VulnerabilityKevAddedPayload {
  cveIds: string[];
  /** Open findings with one of them. */
  count: number;
  /** At most 500; `count` is the real number. */
  vulnerabilityIds: string[];
}

/** `vulnerability.proposed` — AI proposals waiting for review. */
export interface VulnerabilityProposedPayload {
  vulnerabilityIds: string[];
  agentConversationId?: string;
  agentName?: string;
}

/** `vulnerability.created` — manual create via console, REST or MCP. */
export interface VulnerabilityCreatedPayload {
  vulnerabilityIds: string[];
  channel: string;
  status: string;
  apiKeyId?: string;
  clientName?: string;
}

/**
 * `asset.discovered` — the asset rows one discovery batch created under a
 * target (a scan's subdomains, an integration sync). Assets that already
 * existed are not repeated.
 */
export interface AssetDiscoveredPayload {
  targetId: string;
  /** The run that found them, when a scan did. */
  jobHistoryId?: string;
  assetIds: string[];
}

/**
 * `project.assets.added` — the assets one change put into a project: picked
 * by hand, selected by a rule edit, or discovered and selected by the rules.
 * Only assets that were not in the project yet.
 */
export interface ProjectAssetsAddedPayload {
  projectId: string;
  assetIds: string[];
  /** The run whose discovery found them, when one did. */
  jobHistoryId?: string;
}

/** `project.run.completed` — a run of a project workflow finished. */
export interface ProjectRunCompletedPayload {
  projectId: string;
  /** The project workflow (binding) the run belongs to. */
  projectWorkflowId: string;
  workflowName: string;
  jobHistoryId: string;
  /** `failure` when a step failed or was skipped because one it needed did. */
  outcome: RunOutcome;
}

/** `workflow.run.completed` — the run's asset deltas and unfinished steps. */
export interface WorkflowRunCompletedPayload {
  targetId: string;
  targetValue: string;
  /** Newly discovered since the run started. */
  hosts: number;
  ports: number;
  services: number;
  techs: number;
  /** Step ids that failed. */
  failedSteps: string[];
  /** Step ids skipped because a step they needed failed. */
  blockedSteps: string[];
  /** Step ids skipped because the run was cancelled. */
  cancelledSteps: string[];
  /**
   * Hosts this run found first (and that expose at least one service), sorted,
   * capped at a preview. Absent on events published before runs were recorded.
   */
  newHosts?: string[];
  /** How many hosts this run found first; `newHosts` holds the first ones. */
  newHostsTotal?: number;
}

/** True when the run did not execute its whole graph. */
export function hasUnfinishedSteps(
  p: Partial<WorkflowRunCompletedPayload>,
): boolean {
  return (
    (p.failedSteps?.length ?? 0) +
      (p.blockedSteps?.length ?? 0) +
      (p.cancelledSteps?.length ?? 0) >
    0
  );
}

/**
 * `asset.url.discovered` — the URLs one url_discovery run found on a target
 * that no earlier run had stored. One event per target of the run.
 */
export interface UrlDiscoveredPayload {
  jobHistoryId: string;
  targetId: string;
  targetValue: string;
  /** How many new URLs the run stored for the target. */
  count: number;
  /**
   * The first of them, alphabetically. A first discovery stores thousands of
   * URLs, far past what one stream entry should carry, so this is the one
   * payload that ships a preview rather than the full records.
   */
  urls: string[];
}

/** `vulnerability.analysis.completed` — addressed to the requesting user. */
export interface VulnerabilityAnalysisCompletedPayload {
  userId: string;
  vulnerabilityId: string;
  vulnerabilityName: string;
}

/** `report.completed` — a queued report, addressed to who asked for it (or the schedule owner). */
export interface ReportCompletedPayload {
  userId: string;
  reportType: string;
  fileName?: string;
  /** Why it failed, on outcome `failure`. */
  error?: string;
}

export interface EventPayloadMap {
  'asset.discovered': AssetDiscoveredPayload;
  'vulnerability.detected': VulnerabilityDetectedPayload;
  /** Same shape as detected: the findings a job saw again after their fix. */
  'vulnerability.resurfaced': VulnerabilityDetectedPayload;
  'vulnerability.fixed': VulnerabilityFixedPayload;
  'vulnerability.potential.detected': VulnerabilityPotentialDetectedPayload;
  'vulnerability.kev.added': VulnerabilityKevAddedPayload;
  'vulnerability.proposed': VulnerabilityProposedPayload;
  'vulnerability.created': VulnerabilityCreatedPayload;
  'workflow.run.completed': WorkflowRunCompletedPayload;
  'vulnerability.analysis.completed': VulnerabilityAnalysisCompletedPayload;
  'asset.url.discovered': UrlDiscoveredPayload;
  'project.assets.added': ProjectAssetsAddedPayload;
  'project.run.completed': ProjectRunCompletedPayload;
  'report.completed': ReportCompletedPayload;
}

export type PayloadEventName = keyof EventPayloadMap & EventName;

/**
 * The payload of a consumed event, as its contract says — but `Partial`: it
 * arrived over the wire, possibly from an older producer, so every field is
 * read defensively.
 */
export function readPayload<N extends PayloadEventName>(
  _name: N,
  event: ConsumedEvent,
): Partial<EventPayloadMap[N]> {
  const payload = event.payload;
  return typeof payload === 'object' && payload !== null ? payload : {};
}
