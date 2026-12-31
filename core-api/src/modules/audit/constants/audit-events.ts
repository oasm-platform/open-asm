/**
 * v1 audit event dictionary (plan §4, rows 1–35 renumbered).
 *
 * SINGLE SOURCE OF TRUTH: every action is declared exactly once, as an
 * entry in `AUDIT_ACTION_CATALOG` — its key, display label, and the
 * controller method that emits it. `AUDIT_EVENTS`, `AuditAction`,
 * `AUDIT_EVENT_LABELS` and `AUDIT_WIRING` are derived from the catalog, so
 * adding a new action is a one-line catalog entry and nothing else can
 * drift.
 *
 * Naming contract: `resource.action` in past tense, snake_case action,
 * lowercase resource. `AUDIT_WIRING` (derived) is the machine-readable map
 * used by scenario S11 to assert every wired event traces to a real
 * controller method (guard coverage is asserted on top in M4).
 */
export interface AuditActionEntry {
  /** Machine action key, e.g. `workspace.created`. */
  action: string;
  /** English display name served via GET /workspaces/:id/audit/actions. */
  label: string;
  /** Controller class that emits the event (S11 wiring guard). */
  controller: string;
  /** Handler method on the controller that emits the event (S11). */
  method: string;
}

/**
 * One entry per audit action. The `as const` keeps the action values as a
 * literal union so `AuditAction` stays exhaustive; `satisfies` type-checks
 * every entry shape. Adding a new action = one entry here.
 */
export const AUDIT_ACTION_CATALOG = [
  // workspaces (1–12)
  { action: 'workspace.created', label: 'Workspace created', controller: 'WorkspacesController', method: 'createWorkspace' },
  { action: 'workspace.updated', label: 'Workspace updated', controller: 'WorkspacesController', method: 'updateWorkspace' },
  { action: 'workspace.deleted', label: 'Deleted workspace', controller: 'WorkspacesController', method: 'deleteWorkspace' },
  { action: 'workspace.config.updated', label: 'Updated workspace config', controller: 'WorkspacesController', method: 'updateWorkspaceConfigs' },
  { action: 'member.invited', label: 'Invited members', controller: 'WorkspacesController', method: 'createInvitations' },
  { action: 'member.invitation.cancelled', label: 'Cancelled invitation', controller: 'WorkspacesController', method: 'cancelInvitation' },
  { action: 'member.removed', label: 'Removed member', controller: 'WorkspacesController', method: 'removeMember' },
  { action: 'member.permissions.updated', label: 'Changed member permissions', controller: 'WorkspacesController', method: 'updateMemberPermissions' },
  { action: 'permission_group.created', label: 'Created permission group', controller: 'WorkspacesController', method: 'createPermissionGroup' },
  { action: 'permission_group.updated', label: 'Updated permission group', controller: 'WorkspacesController', method: 'updatePermissionGroup' },
  { action: 'permission_group.deleted', label: 'Deleted permission group', controller: 'WorkspacesController', method: 'deletePermissionGroup' },
  // targets (13–15)
  { action: 'target.created', label: 'Added scan target', controller: 'TargetsController', method: 'createMultipleTargets' },
  { action: 'target.updated', label: 'Updated scan target', controller: 'TargetsController', method: 'updateTarget' },
  { action: 'target.deleted', label: 'Deleted scan target', controller: 'TargetsController', method: 'deleteTarget' },
  { action: 'target.assets_imported', label: 'Imported known hostnames', controller: 'TargetsController', method: 'importKnownAssets' },
  // assets (16)
  { action: 'asset.deleted', label: 'Deleted asset', controller: 'AssetsController', method: 'deleteAsset' },
  // projects (17–18, plus the update/archive actions)
  { action: 'project.created', label: 'Created project', controller: 'ProjectsController', method: 'create' },
  { action: 'project.updated', label: 'Updated project', controller: 'ProjectsController', method: 'update' },
  { action: 'project.archived', label: 'Archived project', controller: 'ProjectsController', method: 'archive' },
  { action: 'project.unarchived', label: 'Reopened project', controller: 'ProjectsController', method: 'unarchive' },
  { action: 'project.deleted', label: 'Deleted project', controller: 'ProjectsController', method: 'delete' },
  // internal networks (19–20)
  { action: 'network.created', label: 'Created network', controller: 'InternalNetworksController', method: 'createInternalNetwork' },
  { action: 'network.deleted', label: 'Deleted network', controller: 'InternalNetworksController', method: 'deleteInternalNetwork' },
  // upstream proxies
  { action: 'proxy.created', label: 'Created upstream proxy', controller: 'WorkspaceProxiesController', method: 'create' },
  { action: 'proxy.updated', label: 'Updated upstream proxy', controller: 'WorkspaceProxiesController', method: 'update' },
  { action: 'proxy.enabled', label: 'Enabled upstream proxy', controller: 'WorkspaceProxiesController', method: 'enable' },
  { action: 'proxy.disabled', label: 'Disabled upstream proxy', controller: 'WorkspaceProxiesController', method: 'disable' },
  { action: 'proxy.deleted', label: 'Deleted upstream proxy', controller: 'WorkspaceProxiesController', method: 'remove' },
  { action: 'proxy.imported', label: 'Imported upstream proxies', controller: 'WorkspaceProxiesController', method: 'import' },
  // vulnerabilities (21–22)
  { action: 'vulnerability.status.updated', label: 'Changed vulnerability status', controller: 'VulnerabilitiesController', method: 'bulkDismissVulnerabilities' },
  { action: 'vulnerability.bulk_updated', label: 'Bulk updated vulnerabilities', controller: 'VulnerabilitiesController', method: 'bulkReopenVulnerabilities' },
  { action: 'vulnerability.created', label: 'Created vulnerability manually', controller: 'VulnerabilitiesController', method: 'createVulnerability' },
  { action: 'vulnerability.review.approved', label: 'Approved AI vulnerability proposal', controller: 'VulnerabilitiesController', method: 'approveProposal' },
  { action: 'vulnerability.review.rejected', label: 'Rejected AI vulnerability proposal', controller: 'VulnerabilitiesController', method: 'rejectProposal' },
  { action: 'vulnerability.review.merged', label: 'Merged AI vulnerability proposal', controller: 'VulnerabilitiesController', method: 'mergeProposal' },
  { action: 'vulnerability.settings.updated', label: 'Updated vulnerability settings', controller: 'VulnerabilitiesController', method: 'updateSettings' },
  // reports (23–25)
  { action: 'report.generated', label: 'Requested report', controller: 'ReportsController', method: 'generateSummaryReport' },
  { action: 'report.exported', label: 'Exported report', controller: 'ReportsController', method: 'previewSummaryReport' },
  { action: 'report.deleted', label: 'Deleted report', controller: 'ReportsController', method: 'deleteReport' },
  // jobs (26)
  { action: 'job.cancelled', label: 'Cancelled job', controller: 'JobsRegistryController', method: 'cancelJob' },
  // workflows (27–29)
  { action: 'workflow.created', label: 'Created workflow', controller: 'WorkflowsController', method: 'createWorkflow' },
  { action: 'workflow.updated', label: 'Updated workflow', controller: 'WorkflowsController', method: 'updateWorkflow' },
  { action: 'workflow.deleted', label: 'Deleted workflow', controller: 'WorkflowsController', method: 'deleteWorkflow' },
  // integrations (30–32)
  { action: 'integration.connected', label: 'Connected integration', controller: 'IntegrationsController', method: 'createIntegration' },
  { action: 'integration.disconnected', label: 'Disconnected integration', controller: 'IntegrationsController', method: 'deleteIntegration' },
  { action: 'integration.settings.updated', label: 'Updated integration settings', controller: 'IntegrationsController', method: 'updateIntegration' },
  // api keys (33–35)
  { action: 'api_key.created', label: 'Created API key', controller: 'ApiKeysController', method: 'create' },
  { action: 'api_key.updated', label: 'Updated API key', controller: 'ApiKeysController', method: 'update' },
  { action: 'api_key.disabled', label: 'Disabled API key', controller: 'ApiKeysController', method: 'disable' },
  { action: 'api_key.enabled', label: 'Enabled API key', controller: 'ApiKeysController', method: 'enable' },
  { action: 'api_key.deleted', label: 'Deleted API key', controller: 'ApiKeysController', method: 'remove' },
  { action: 'api_key.auth_failed', label: 'API key authentication failed', controller: 'ApiKeyAuthenticatorService', method: 'authenticate' },
  // audit (35)
  { action: 'audit.exported', label: 'Exported audit log', controller: 'AuditEventsController', method: 'exportAuditEvents' },
  // artifacts / storage (36–42)
  { action: 'artifact.created', label: 'Agent saved file', controller: 'AgentsController', method: 'streamMessage' },
  { action: 'artifact.downloaded', label: 'Downloaded file', controller: 'ArtifactsController', method: 'download' },
  { action: 'artifact.updated', label: 'Changed file access', controller: 'ArtifactsController', method: 'update' },
  { action: 'artifact.shared', label: 'Shared file', controller: 'ArtifactsController', method: 'addShares' },
  { action: 'artifact.unshared', label: 'Unshared file', controller: 'ArtifactsController', method: 'removeShare' },
  { action: 'artifact.deleted', label: 'Deleted file', controller: 'ArtifactsController', method: 'remove' },
  { action: 'storage.quota.updated', label: 'Changed storage quota', controller: 'AdminWorkspacesController', method: 'updateStorageQuota' },
  // tools (43–44)
  { action: 'tool.installed', label: 'Installed tool', controller: 'ToolsController', method: 'installTool' },
  { action: 'tool.uninstalled', label: 'Uninstalled tool', controller: 'ToolsController', method: 'uninstallTool' },
  // workers (45)
  { action: 'worker.removed', label: 'Removed worker', controller: 'WorkersController', method: 'removeWorker' },
] as const satisfies readonly AuditActionEntry[];

/** Union of every catalog action key — the type for the audit DTOs' `@IsIn`. */
export type AuditAction = (typeof AUDIT_ACTION_CATALOG)[number]['action'];

/**
 * All action keys, in catalog order. Used by the query DTO (`@IsIn`) and the
 * S10/S11 specs; derived, so it can never drift from the catalog.
 */
export const AUDIT_EVENTS = AUDIT_ACTION_CATALOG.map(
  (entry) => entry.action,
);

/**
 * English display names for every audit action — the source for the console
 * UI (action filter dropdown + table/sheet labels), served via
 * GET /workspaces/:id/audit/actions. Derived from the catalog; the S10 spec
 * asserts key order/completeness can never drift.
 */
export const AUDIT_EVENT_LABELS = Object.fromEntries(
  AUDIT_ACTION_CATALOG.map((entry) => [entry.action, entry.label]),
) as Record<AuditAction, string>;

/**
 * Validates `resource(.sub_resource).action` naming (e.g. `workspace.created`,
 * `workspace.config.updated`, `permission_group.created`). One or more
 * `[a-z_]+` segments after the resource noun.
 * ponytail: plan §4 wrote `^[a-z]+\.[a-z_]+$` (single dot, no underscore in
 * the first segment), which cannot match
 * `workspace.config.updated` / `permission_group.created`; the
 * repeated-segment form below is the intent-preserving fix.
 */
export const AUDIT_EVENTS_RE = /^[a-z_]+(\.[a-z_]+)+$/;

/**
 * Static map action → controller class + method where the event will be
 * emitted (plan §6 wiring map). Derived from the catalog. Entries whose
 * endpoint does not exist in the v1 surface yet (asset delete, api key
 * create/update/disable/enable/delete, audit export) point at the planned method on the module's
 * main controller; S11 tracks them via its NOT_YET_RESOLVABLE list until the
 * endpoint lands (M3/M4).
 */
export const AUDIT_WIRING: Record<
  AuditAction,
  { controller: string; method: string }
> = Object.fromEntries(
  AUDIT_ACTION_CATALOG.map((entry) => [
    entry.action,
    { controller: entry.controller, method: entry.method },
  ]),
) as Record<AuditAction, { controller: string; method: string }>;
