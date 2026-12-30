# targets module

Scan roots of a workspace: a domain, IP, CIDR or Git organization. A target owns its assets. Creating one creates its first assets and kicks off the matching workflow through an in-process event.

## Layout

- `targets.controller.ts`: HTTP routes on `targets`.
- `targets.service.ts`: `TargetsService`: validation, bulk create (with assets), `importKnownAssets` (existing DOMAIN target only), update, delete, `reScan`, scan schedule, export query, GIT_ORG repositories. `known-assets.ts` holds the hostname/URL/IP normalizers used by the import.
- `target-overview.service.ts`: `TargetOverviewService`: overview, runs, changes, summary (raw SQL over assets, jobs, vulnerabilities, issues, projects). The changes feed (raised and closed), the weekly chart and `newVulnerabilities` of a run leave potential findings out: most of them close without a fix. Exports `STALE_DAYS = 30`.
- `targets-export.ts`: export formats, the exportable fields (`TargetExportField`) with how each is read, and the CSV/JSON/TXT writers.
- `entities/target.entity.ts`: `Target`, `TargetSource`, `GitOrgTargetSettings`. `TargetType` lives in `common/enums/enum.ts` and is re-exported here.
- `cidr.ts` (parse/format/overlap), `target-logo.ts` (`resolveTargetLogo`), `target-source.dto.ts` (source enrichment).
- `dto/targets.dto.ts`, `dto/target-overview.dto.ts`.
- `processors/assets-discovery-schedule.processor.ts`: `AssetsDiscoveryScheduleConsumer`, the consumer of the scan-schedule queue.

## Public surface

| Route | Permission |
|---|---|
| `POST targets/bulk` | `target.write`, **and** the caller must own the workspace (see Invariants) |
| `GET targets`, `GET targets/export` (CSV, JSON or TXT, see Invariants), `GET targets/summary` | `target.read` |
| `GET targets/:id`, `:id/overview`, `:id/runs`, `:id/changes`, `:id/repositories` | `target.read` |
| `PATCH targets/:id` (scanSchedule, GIT_ORG settings) | `target.write` |
| `POST targets/:id/re-scan` | `target.write`; `TargetsService.reScan` |
| `POST targets/:id/assets/import` | `target.write` + `asset.write`, **and** the caller must own the workspace; `TargetsService.importKnownAssets` |
| `DELETE targets/:id` | `target.write`, **and** workspace owner; `@ApiKeyAccess()` and `@RequirePasswordConfirmation()` (session users need a recent password confirmation; API keys skip it) |

- Exports `TargetsService`; imported by `IntegrationsModule`, `InternalNetworksModule`, `StatisticModule`, `SearchModule` and `AgentsModule`. It also provides `TriggerWorkflowService` (from `workflows/`), and this is the **only** module that provides it.
- Event bridge: `@PublishEvent` sends `target.created` (bulk), `target.updated` (PATCH) and `target.assets_imported` (known-host import, metadata counts). `target.deleted` is not on the stream: `deleteTarget` writes it only as an audit row via `AuditService.auditSafely`. After the create transaction, `createMultipleTargets` publishes `asset.discovered` once per target for its new assets; `importKnownAssets` does the same for newly created imported assets so project scope rules can add them.
- In-process events (`EventEmitter2`): `target.<type>.create` for each created target (`target.domain.create`, `target.cidr.create`, `target.ip.create`, `target.git_org.create`), and `target.git_org.re-scan` when GIT_ORG settings change. `reScan` emits `target.<type>.re-scan` (with `{ jobRunType }` as a third argument) after bumping `reScanCount` and `lastDiscoveredAt`, or `target.git_org.re-scan` for GIT_ORG targets. In a banned workspace (checked on the target's own `workspaceId`, because the schedule consumer passes none) a user re-scan is a 403 and a scheduled one returns a skipped message, neither counting a re-scan; a host target without its primary asset (`AssetsService.hasPrimaryAsset`) gives 404.
- BullMQ: registers `ASSETS_DISCOVERY_SCHEDULE` and adds one repeatable job per scheduled target (job name = target id, data `{ id }`, `repeat.pattern` = the `CronSchedule` value). The consumer, `AssetsDiscoveryScheduleConsumer` (`processors/assets-discovery-schedule.processor.ts`), lives here too and calls `TargetsService.reScan` with `JobRunType.SCHEDULED`.
- MCP/agent tools: none read this module; targets are listed through `query_attack_surface` (`targets` resource, attack-surface-query module), which replaced `retrieve_targets`. Agent-only `create_project` and `add_targets` go through `ensureTargets` in `agents/tools/project-build.tools.ts`, which looks existing values up with `findByWorkspaceAndValues` first and sends only new ones to `createMultipleTargets` (duplicates are rejected, see Gotchas).

## Data model

- `targets`: unique `(workspaceId, value)` in the DB (also on the entity), plus unique `(id, workspaceId)`: the target of the assets' composite FK `(targetId, workspaceId)` (see `assets/AGENTS.md`). `workspaceId` must never change once assets exist. Hard delete, no soft delete.
- FKs: `workspaceId` → workspace CASCADE; `internalNetworkId` → internal network CASCADE (deleting a network deletes its targets); `integrationId` → integration SET NULL (a GIT_ORG target stays, syncing pauses).
- Deleting a target cascades in the DB to `assets` and from there to services, jobs, vulnerabilities (and their comments). `issue_links` rows that point at it are not removed (they have no FK).
- `jobId` holds the BullMQ `repeatJobKey`, not a job id. `status`, `totalAssets`, `totalAssetServices` and `logo` are computed, not columns.
- `source` is set once at creation: `gitOrgSources` (github/gitlab from the integration) → the caller's `source` argument → `MANUAL`.

## Invariants

- `createMultipleTargets` and `deleteTarget` call `WorkspacesService.getWorkspaceByIdAndOwner`: 403 unless the caller is the workspace **owner**, whatever role permissions say. Integration connectors pass `actingUserContext`. `InternalNetworksService` passes the user it was called with.
- Validation (`validateTargetValue`): DOMAIN must not be an IP; IP and CIDR must be public; CIDR prefix must be /24–/32. `source = AWS` (`isTrustedCidrSource`) allows private ranges and any prefix. GIT_ORG values match `GIT_ORG_VALUE_REGEX`, are lower-cased and trimmed of trailing slashes, and must name a SOURCE_CODE integration of the same workspace whose host prefixes the value.
- Manual CIDRs (not internal network, not AWS) are normalised to the network address (`formatCidr(parseCidr())`) and rejected when they overlap another external CIDR of the workspace or of the same request (`assertNoCidrOverlap`).
- Assets created on insert: DOMAIN/IP get one primary asset. CIDR gets **one asset per address** (`expandCIDRToIPs`, the first one is primary), inserted in chunks of `ASSET_INSERT_CHUNK = 1000` with `orIgnore`. IP/CIDR addresses also get a `target_ip` `ip_observations` row (same chunks), and after commit `IpGeolocationService.requestLookup` is called best-effort for their geolocation. Existing IP/CIDR target assets get theirs from the data-only `BackfillTargetIpObservations` migration (the geolocation sweep discovers the new observations). GIT_ORG gets none; repositories come from `RepositorySyncService` on `target.git_org.create`.
- `importKnownAssets` checks the workspace owner like create/delete (imported hosts are enabled and cannot be deleted individually), accepts hostnames (or HTTP(S) URLs) plus optional known IPs for ONE existing DOMAIN target and never creates a target. Row validation is the pure `prepareKnownAssetRows` in `known-assets.ts`; assets are looked up by candidate host only (`id`/`value`, matching canonical lower-case/rtrim values), created with metadata `{ knownImport: { importedAt, importedBy, batchId } }` via `.orIgnore()`, then re-read for persisted IDs (a concurrent loser reports `existing`). A matched existing host that is disabled is re-enabled (`isEnabled=true`) so the accepted resolve scope equals what StepScopeLoader can load. Precedence: a hostname that is its own target (`covering.id !== target.id`) is `covered_by_target` even when the current target also has a discovered asset; the target's own apex is not covered by itself. Hosts outside the apex are `rejected` (`outside_target_domain`), existing same-target assets are `existing`. Known IPs become `known_ip` observations (kept through later DNS facet replacement). `asset.discovered` (with the importing user as actor) is published for newly created assets and for existing assets that received a `known_ip` (so IP/CIDR project rules re-evaluate them); `target.domain.known-assets-import` carries `{ assetIds }` = accepted created/existing ids **minus assets that already have a pending/in-progress `SUBDOMAINS` job whose category declares `host` and not `target`**, so `known_host_resolution` runs resolve-only `dnsx` only for idle accepted hosts and a pending port scan never blocks DNS resolution.
- Every service query filters on `workspaceId` directly (targets carry it, no join needed).
- `getTargetsInWorkspace` pages first: it selects the page of ids from `targets` alone (target-level filters, `value` as escaped `ILIKE`), counts there, and only then joins assets, services and jobs for those ids. A `status` filter or a `totalAssetServices` / `duration` sort needs the aggregate before `LIMIT`, so those keep the old whole-workspace path. Do not join `workspace.workspaceMembers` there: it multiplies rows by the member count.
- `GET targets/export` takes the list filters (`TargetFiltersQueryDto`), `format` and `fields`. The list and the export share `filteredTargets`, so a new list filter goes in both `TargetFiltersQueryDto` and there. Without `format` and `fields` the response must stay what it was before they existed: CSV with `value,type,lastDiscoveredAt,createdAt` and DD-MM-YYYY dates. Every other export writes ISO 8601 dates. Assets, services and jobs are read only for the fields in `AGGREGATE_EXPORT_FIELDS` or a `status` filter (applied after the read), and `withListDetails` runs only for `DETAIL_EXPORT_FIELDS`. Both go 500 targets (`EXPORT_CHUNK`) at a time. `aggregatesByTarget` reads jobs and services in separate queries; do not join them together there.

## Coupling

- Imports `AssetsModule`, `IpGeolocationModule` and `JobsRegistryModule` (`TriggerWorkflowService` uses `WorkflowRunnerService`). `TargetsService` injects `AssetsService` (and exposes it as public `assetService`), `WorkspacesService`, `AuditService`, `EventBridgeService` and `IpGeolocationService`. It writes `assets` and `target_ip` `ip_observations` rows directly inside its transaction, with their `workspaceId`.
- `importKnownAssets` writes `known_ip` `ip_observations` too. Its target event is matched by `workflows/templates/known_host_resolution.yaml` (`on.target: [domain.known-assets-import]`); its `{ assetIds }` third argument makes `TriggerWorkflowService` pass the accepted asset scope to the run, so the resolve-only `dnsx` step covers only those hosts (busy resolve jobs are skipped). `workflow-graph.filterGraphByAssetsDiscovery` keeps `host`-input subdomains steps when assets discovery is disabled, regardless of connector slug. The import audit event is `target.assets_imported`.
- `TriggerWorkflowService.onModuleInit` subscribes with `eventEmitter.onAny`, so **every** in-process event in the app is treated as a possible workflow trigger: `<a>.<b>` is matched against `workflow.content.on.<a>` containing `<b>`, in the workspace of the payload's `workspaceId` (target events carry the `Target` row); a payload without one is skipped before any query. Project workflows (`project-%`, `group-%` file paths) are excluded.
- Callers of `TargetsService`: integrations connectors (aws, cloudflare, vercel: `findByWorkspaceAndValues` then `createMultipleTargets`), `InternalNetworksService`, `SearchService`, agents tools. `StatisticModule` and `SearchModule` import `TargetsModule`.
- `RepositorySyncService` (integrations) reads and stamps GIT_ORG targets through `findInWorkspace` and `markDiscovered`.
- Consumes `WORKSPACE_DELETING_EVENT` (`onWorkspaceDeleting`, awaited, `suppressErrors: false`): deletes every target of the workspace being deleted.
- Other code that touches `targets` directly: `WorkspacesService` reads it (`getWorkspaceIdByTargetId`, cached 60 s). `StatisticService` reads the table.

## Gotchas

- Duplicates are **rejected, not skipped**: any value that already exists gives `400 Target already exists: …`, even though `BulkTargetResultDto` has `skipped`/`totalSkipped` and the Swagger text says "skipping duplicates". `skipped` is always empty. The per-internal-network duplicate branch cannot help either: the DB unique `(workspaceId, value)` still blocks the same value on a second network.
- `GET targets/:id` returns an empty 200 body, not 404, for an unknown id (`getTargetById` returns the raw row or `undefined`).
- Static routes (`summary`, `export`) are declared before `:id`; keep that order when adding routes.
- `onModuleInit` → `handleUpdateScanSchedule` re-creates schedulers for targets with a schedule and no `jobId` on every boot. Changing `scanSchedule` removes the old scheduler by `jobId` first.
- The schedule job data is `{ id }` only. The consumer passes `job.data.workspaceId` (undefined) to `reScan`, and TypeORM drops `undefined` keys from `where`, so the lookup ends up by id only.

## Testing

Unit specs: `targets.service.spec.ts`, `targets.controller.spec.ts`, `processors/assets-discovery-schedule.processor.spec.ts`, `target-overview.service.spec.ts`, `cidr.spec.ts`, `target-logo.spec.ts`, `target-source.dto.spec.ts`. E2E: `core-api/test/targets.e2e-spec.ts`.

Also `known-assets.spec.ts` (hostname/URL/IP normalizers and pure row preparation) and `core-api/test/target-known-assets-import.e2e-spec.ts` (existing DOMAIN import including a seeded root asset covered by an own target, apex-as-existing, nested-array 400, `covered_by_target`, known_ip, null-DNS fill from later discovery, concurrent imports, and the resolve-only run scope).
