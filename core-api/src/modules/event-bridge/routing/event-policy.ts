import type { EventName } from '../contracts/event-catalog';


/**
 * Routing metadata for every catalog event, kept OUT of `event.ts` on purpose.
 *
 * `connectors/event.ts` is the wire contract: the catalog tree, the name union,
 * the lookups. Adding a field to `EventLeaf` would mean editing 86 object
 * literals and the shape assertions in `event.spec.ts` for information that no
 * producer needs. Routing is a separate concern, so it lives here, and the
 * compiler enforces that it stays complete: `Record<EventName, EventPolicy>`
 * makes a missing key a build error rather than an event that silently stops
 * being audited.
 *
 * `persist: true` is what makes an event a row in `audit_events` — it replaces
 * `AUDIT_ACTION_CATALOG` as the source of truth for "is this audit-worthy"
 * once this map covers all 35 audit names.
 */
export interface EventPolicy {
  /** `true` ⇒ the audit sink materializes this event into `audit_events`. */
  persist: boolean;
  /** Routing weight for the notification / email groups. */
  severity: 'normal' | 'important' | 'critical';
}

/**
 * One entry per catalog leaf. `Record<EventName, …>` is the exhaustiveness
 * check — a new catalog leaf without a policy here fails `task api:build`.
 *
 * `persist` mirrors the audit trail the app had before the event bus: the 47
 * `AUDIT_ACTION_CATALOG` names are `true`, and the runtime-only leaves
 * (`scan.*`, `issue.*`, `worker.*`, `notification.*`, `statistics.aggregated`,
 * `system_config.cleaned`, `storage.object.deleted`) are `false` because they
 * are operational signals rather than user-attributable actions.
 */
export const EVENT_POLICY: Record<EventName, EventPolicy> = {
  // ─── Audit trail (47, mirrors AUDIT_ACTION_CATALOG one-for-one) ───────────
  'workspace.created': { persist: true, severity: 'important' },
  'workspace.updated': { persist: true, severity: 'normal' },
  'workspace.deleted': { persist: true, severity: 'critical' },
  'workspace.config.updated': { persist: true, severity: 'normal' },
  'member.invited': { persist: true, severity: 'important' },
  'member.invitation.cancelled': { persist: true, severity: 'normal' },
  'member.removed': { persist: true, severity: 'critical' },
  'member.permissions.updated': { persist: true, severity: 'critical' },
  'permission_group.created': { persist: true, severity: 'important' },
  'permission_group.updated': { persist: true, severity: 'important' },
  'permission_group.deleted': { persist: true, severity: 'important' },
  'target.created': { persist: true, severity: 'normal' },
  'target.updated': { persist: true, severity: 'normal' },
  'target.deleted': { persist: true, severity: 'important' },
  'target.assets_imported': { persist: true, severity: 'normal' },
  'asset.deleted': { persist: true, severity: 'normal' },
  'project.created': { persist: true, severity: 'normal' },
  'project.updated': { persist: true, severity: 'normal' },
  'project.archived': { persist: true, severity: 'normal' },
  'project.unarchived': { persist: true, severity: 'normal' },
  'project.deleted': { persist: true, severity: 'normal' },
  'network.created': { persist: true, severity: 'normal' },
  'network.deleted': { persist: true, severity: 'important' },
  // A new proxy starts disabled and turning one off only stops routing, so
  // those stay normal; enabling or re-pointing a proxy sends scan traffic to
  // whoever runs it, which is the integration.connected kind of change
  'proxy.created': { persist: true, severity: 'normal' },
  'proxy.updated': { persist: true, severity: 'important' },
  'proxy.enabled': { persist: true, severity: 'important' },
  'proxy.disabled': { persist: true, severity: 'normal' },
  'proxy.deleted': { persist: true, severity: 'important' },
  // Imported proxies are created disabled, like proxy.created
  'proxy.imported': { persist: true, severity: 'normal' },
  'vulnerability.status.updated': { persist: true, severity: 'normal' },
  'vulnerability.bulk_updated': { persist: true, severity: 'normal' },
  'vulnerability.review.approved': { persist: true, severity: 'normal' },
  'vulnerability.review.rejected': { persist: true, severity: 'normal' },
  'vulnerability.review.merged': { persist: true, severity: 'normal' },
  'vulnerability.settings.updated': { persist: true, severity: 'normal' },
  'report.generated': { persist: true, severity: 'normal' },
  'report.exported': { persist: true, severity: 'important' },
  'report.deleted': { persist: true, severity: 'normal' },
  'job.cancelled': { persist: true, severity: 'normal' },
  'workflow.created': { persist: true, severity: 'normal' },
  'workflow.updated': { persist: true, severity: 'normal' },
  'workflow.deleted': { persist: true, severity: 'important' },
  'integration.connected': { persist: true, severity: 'important' },
  'integration.disconnected': { persist: true, severity: 'normal' },
  'integration.settings.updated': { persist: true, severity: 'normal' },
  'api_key.created': { persist: true, severity: 'important' },
  'api_key.updated': { persist: true, severity: 'important' },
  'api_key.disabled': { persist: true, severity: 'important' },
  'api_key.enabled': { persist: true, severity: 'important' },
  'api_key.deleted': { persist: true, severity: 'important' },
  'api_key.auth_failed': { persist: true, severity: 'important' },
  'audit.exported': { persist: true, severity: 'important' },
  'artifact.created': { persist: true, severity: 'normal' },
  'artifact.downloaded': { persist: true, severity: 'normal' },
  'artifact.updated': { persist: true, severity: 'important' },
  'artifact.shared': { persist: true, severity: 'important' },
  'artifact.unshared': { persist: true, severity: 'important' },
  'artifact.deleted': { persist: true, severity: 'important' },
  'storage.quota.updated': { persist: true, severity: 'important' },
  'tool.installed': { persist: true, severity: 'normal' },
  'tool.uninstalled': { persist: true, severity: 'important' },

  // ─── Runtime events ──────────────────────────────────────────────────────
  // `persist: false` on all of them: they are operational signals, not the 47
  // user-attributable actions the audit trail declared. A workflow run closing
  // is visible through `job.completed`/`job.failed` already.
  'workflow.run.started': { persist: false, severity: 'normal' },
  'report.completed': { persist: false, severity: 'normal' },
  'workflow.run.completed': { persist: false, severity: 'normal' },
  'workflow.run.failed': { persist: false, severity: 'important' },
  'workflow.run.cancelled': { persist: false, severity: 'normal' },
  'workflow.run.retriggered': { persist: false, severity: 'normal' },
  'vulnerability.dismissed': { persist: false, severity: 'normal' },
  'vulnerability.reopened': { persist: false, severity: 'normal' },
  'vulnerability.detected': { persist: false, severity: 'important' },
  'vulnerability.resurfaced': { persist: false, severity: 'important' },
  'vulnerability.potential.detected': { persist: false, severity: 'normal' },
  'vulnerability.kev.added': { persist: false, severity: 'important' },
  'vulnerability.fixed': { persist: false, severity: 'normal' },
  'vulnerability.proposed': { persist: false, severity: 'normal' },
  'vulnerability.created': { persist: true, severity: 'normal' },
  'vulnerability.comment.created': { persist: false, severity: 'normal' },
  'vulnerability.analysis.started': { persist: false, severity: 'normal' },
  'vulnerability.analysis.completed': { persist: false, severity: 'normal' },
  'vulnerability.analysis.failed': { persist: false, severity: 'normal' },
  'audit.retention.purged': { persist: false, severity: 'normal' },
  'target.scan.completed': { persist: false, severity: 'normal' },
  'target.discovered': { persist: false, severity: 'normal' },
  'asset.discovered': { persist: false, severity: 'important' },
  'asset.updated': { persist: false, severity: 'normal' },
  'asset.enabled_changed': { persist: false, severity: 'normal' },
  'asset.url.discovered': { persist: false, severity: 'normal' },
  'project.assets.added': { persist: false, severity: 'normal' },
  'project.run.completed': { persist: false, severity: 'normal' },
  'job.created': { persist: false, severity: 'normal' },
  'job.started': { persist: false, severity: 'normal' },
  'job.completed': { persist: false, severity: 'normal' },
  'job.failed': { persist: false, severity: 'important' },
  'job.skipped': { persist: false, severity: 'normal' },
  'job.retried': { persist: false, severity: 'normal' },
  'job.released': { persist: false, severity: 'normal' },
  'job.reset_stuck': { persist: false, severity: 'normal' },
  'job.result.cleaned': { persist: false, severity: 'normal' },
  'integration.sync.started': { persist: false, severity: 'normal' },
  'integration.sync.succeeded': { persist: false, severity: 'normal' },
  'integration.sync.failed': { persist: false, severity: 'important' },
  'integration.ticket.created': { persist: false, severity: 'normal' },

  // Worker lifecycle is state transitions ONLY — there is no `worker.alive`
  // leaf, because liveness is read from `workers.lastSeenAt` +
  // `AliveStreamManager` and pushed as a bare timestamp update. A heartbeat
  // on the stream would let it crowd out the audit trail inside MAXLEN.
  'worker.joined': { persist: false, severity: 'normal' },
  'worker.disconnected': { persist: false, severity: 'normal' },
  'worker.timed_out': { persist: false, severity: 'normal' },
  'worker.rejoined': { persist: false, severity: 'normal' },
  // A user revoking a worker's token is an audit action, not liveness.
  'worker.removed': { persist: true, severity: 'important' },
  'worker.network.connected': { persist: false, severity: 'normal' },
  'worker.agent_mode.enabled': { persist: false, severity: 'normal' },

  'scan.schedule.created': { persist: false, severity: 'normal' },
  'scan.schedule.updated': { persist: false, severity: 'normal' },
  'scan.schedule.deleted': { persist: false, severity: 'normal' },
  'scan.schedule.fired': { persist: false, severity: 'normal' },

  'issue.created': { persist: false, severity: 'normal' },
  'issue.opened': { persist: false, severity: 'normal' },
  'issue.closed': { persist: false, severity: 'normal' },
  'issue.updated': { persist: false, severity: 'normal' },
  'issue.resolved': { persist: false, severity: 'normal' },
  'issue.assigned': { persist: false, severity: 'normal' },
  'issue.deleted': { persist: false, severity: 'normal' },
  'issue.link.added': { persist: false, severity: 'normal' },
  'issue.link.removed': { persist: false, severity: 'normal' },
  'issue.comment.created': { persist: false, severity: 'normal' },
  'issue.comment.updated': { persist: false, severity: 'normal' },

  'statistics.aggregated': { persist: false, severity: 'normal' },
  'system_config.cleaned': { persist: false, severity: 'normal' },
  'storage.object.deleted': { persist: false, severity: 'normal' },
  // Read by group `audit` for metrics only — the `notifications` group must NOT
  // consume domain `notification`, or it would loop on its own output.
  'notification.sent': { persist: false, severity: 'normal' },
  'notification.failed': { persist: false, severity: 'normal' },
  // A UI refresh hint for the conversation owner only (`OWNER_ONLY_EVENTS` in
  // the events module); no lane subscribes to the `agent` domain.
  'agent.http_requests.recorded': { persist: false, severity: 'normal' },
  // Same: pointers for the conversation owner's console, never audited.
  'agent.exploration.updated': { persist: false, severity: 'normal' },
  'agent.operator.question': { persist: false, severity: 'normal' },
};

/** Audit sink filter: does this event belong in `audit_events`? */
export function isPersisted(name: EventName): boolean {
  return EVENT_POLICY[name]?.persist === true;
}

/** Routing weight, used by the notification / email groups. */
export function eventSeverity(name: EventName): EventPolicy['severity'] {
  return EVENT_POLICY[name]?.severity ?? 'normal';
}
