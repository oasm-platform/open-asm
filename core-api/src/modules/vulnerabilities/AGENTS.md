# vulnerabilities module

Findings on assets: list/detail/statistics, the lifecycle (new → active → fixed → resurfaced), dismissals and time-boxed risk acceptance, the review gate for AI-proposed findings, SLA settings, and AI analysis. The scanner **ingest** lives in `data-adapter/`, not here.

## Layout

- `vulnerabilities.controller.ts`: HTTP routes on `vulnerabilities`.
- `vulnerabilities.service.ts`: `VulnerabilitiesService`: `scan`, list/detail/timeline/statistics, bulk dismiss/reopen, `claimFix`, AI analysis enqueue and process.
- `vulnerability-lifecycle.service.ts`: `VulnerabilityLifecycleService`: auto-close on covering scans (`onScanJobCompleted`), `expireRiskAcceptances`, settings and `recomputeDueAt`.
- `vulnerability-review.service.ts`: `VulnerabilityReviewService`: `propose` (agents; its result carries the severity the finding has stored, which the exploration graph reads instead of the caller's claim), `checkEvidence`, `approve`, `reject`, `bulkApprove`, `bulkReject`, `merge`, `duplicates`.
- `evidence-check.ts`: pure matcher for agent evidence (`checkCitations`, `findQuote`, `normalizeWhitespace`, `MIN_QUOTE_CHARS` = 8).
- `vulnerability-lifecycle.ts` (`scanScopeKey`, `stableJson`, `loadVulnerabilitySettings`, `insertInChunks`, `returnedRows`), `vulnerability-settings.ts` (`DEFAULT_VULNERABILITY_SETTINGS`, `computeDueAt`).
- `open-vulnerability.ts` (`openVulnerabilityCondition`, `approvedVulnerabilityCondition`, `fixedVulnerabilityCondition`), `vulnerability-status.ts` (`VulnerabilityStatus` list filter), `vulnerability-filter.ts` (filter tree: `VULNERABILITY_FILTER_SCHEMA`, `collectStatusConditions`, `filterSelectsReviewStatus`), `detected-vulnerability.ts` (`toDetectedVulnerability`).
- `processors/vulnerability-analysis.processor.ts`, `vulnerability-risk-expiry.cron.ts`.

## Public surface

| Route | Permission |
|---|---|
| `GET vulnerabilities`, `statistics`, `activity`, `settings`, `:id`, `:id/timeline`, `:id/review/duplicates` | `vulnerability.read` |
| `POST scan`, `claim-fix`, `dismiss`, `reopen` | `vulnerability.write` |
| `POST :id/review/approve`, `:id/review/reject`, `:id/review/merge` | `vulnerability.write` |
| `POST review/approve`, `review/reject` (bulk, at most `BULK_REVIEW_MAX` = 200 ids) | `vulnerability.write` |
| `POST :id/analyze` (`forceRerun`), `DELETE :id/analyze` | `vulnerability.write` |
| `PUT settings` | `workspace.config` |

- `GET activity` (`getActivity`, dashboard feed) pages `vulnerability_events` of the whole workspace, newest first, optional `types[]` filter. It filters on both `e."workspaceId"` (index `IDX_vulnerability_events_workspaceId_occurredAt`) and the target join. Static routes like `activity` must stay above `:id`.
- Comment routes for findings live in the `comments` module.
- Exports `VulnerabilitiesService`, `VulnerabilityLifecycleService`, `VulnerabilityReviewService` and `VulnerabilityAnalyzerRegistry`; imported by `AgentsModule` and `StatisticModule`.
- Events through `@PublishEvent`: `vulnerability.status.updated` (`dismiss` and `claim-fix`), `vulnerability.bulk_updated` (`reopen`), `vulnerability.settings.updated`, `vulnerability.review.approved|rejected|merged` (the bulk routes publish one event with `{ action: 'bulk', count, ids }` of the decided ids). Published from services: `vulnerability.proposed` (propose), `vulnerability.detected` (approve, so issue rules run on approved AI findings), `vulnerability.fixed` (auto-close), `vulnerability.analysis.completed` (processor, addressed to the requesting user). `vulnerability.dismissed`, `vulnerability.reopened`, `analysis.started` and `analysis.failed` are in the catalog, but nothing publishes them.
- BullMQ `VULNERABILITY_ANALYSIS` (`vulnerability-analysis`): job name = vulnerability id, data = the analysis payload plus `workspaceId` and `userId`, removed on complete and on fail.
- Consumes the in-process `JOB_RESULT_SYNCED_EVENT` (`@OnEvent`, `promisify: true`) in `VulnerabilityLifecycleService.onJobResultSynced`.
- Cron `VulnerabilityRiskExpiryCron`: `5 * * * *`, `@Lock('cron:vulnerability-risk-expiry')`.
- Agent/MCP tools: `investigate_vulnerability` (read, also on MCP); listing findings goes through `query_attack_surface` (`vulnerabilities` resource, attack-surface-query module), which replaced `discover_vulnerabilities`. `propose_vulnerability` (agent mode only) calls `VulnerabilityReviewService.propose`.

## Data model

- `vulnerabilities`: unique `fingerprint`. FK to asset CASCADE, so findings disappear with their asset or target. `jobHistoryId`, `lastSeenJobHistoryId`, `fixedByJobHistoryId` SET NULL. No soft delete. `workspaceId` (NOT NULL, composite FK `(assetId, workspaceId)` → assets, trigger-filled when a writer omits it; see `assets/AGENTS.md`) is never in `RESCAN_OVERWRITE_COLUMNS`.
- Lifecycle columns: `detectionStatus` (`new|active|resurfaced|fixed`), `timesDetected`, `resurfacedCount`, `missedScans`, `scanScopeKey`, `fixedAt`, `fixClaimedAt/ById`, `dueAt`. Review columns: `reviewStatus` (default `approved`), `reviewedBy/At`, `reviewNote`, `discoveredBy`.
- `vulnerability_dismissals`: one per finding (unique `vulnerabilityId`, CASCADE). `expiresAt` is set only for `risk_accepted`.
- `vulnerability_events`: the timeline, CASCADE. It carries its own `workspaceId`. Rows are written on transitions and user actions only, never on each re-detection.
- `vulnerability_sources`: tool / AI agent / person provenance per finding (CASCADE). Merge moves these rows to the target finding.
- Settings are not a table: `workspaces.settings.vulnerabilityManagement` jsonb, merged over `DEFAULT_VULNERABILITY_SETTINGS`.

## Invariants

- **Tenant path is `vulnerability → asset → target.workspaceId`.** Every query joins it (`assertInWorkspace`, `findInWorkspace`, `findPending`). Another tenant's id gives 404.
- "Open" means approved, `detectionStatus IN (new, active, resurfaced)` and no **unexpired** dismissal. Every count (dashboard, reports, projects, targets, this list) must use `openVulnerabilityCondition`, so the numbers match across screens. An expired risk acceptance counts as open even before the cron deletes its row.
- **Filter tree fields** (`filter` param, shared engine `common/utils/filter-tree.ts`; every field is allowlisted with a value `check`, values only go into bind params): `name|severity|tag|host|ip|port|cve|cwe|target|tool|affectedUrl|cvssScore|epssScore` plus `status` (eq/neq/in/notIn; every `VulnerabilityStatus` except `all`, each branch is the exact `vulnerabilityStatusCondition` SQL of the legacy param), `discoveredBy` (eq/neq/in/notIn), `overdue` (eq `true|false`, same SQL as the legacy param, NULL `dueAt` is not overdue) and `created` (gt/gte/lt/lte on `firstDetectedDate`, ISO-8601 date or datetime, exact instant: a bare `lte 2026-01-31` means midnight, unlike legacy `createdTo` which covers the whole day). `exists`/`missing` (no `value`, or `""`) exist for `tag|cve|cwe|port|ip|affectedUrl|tool`. Negations are COALESCEd in the compiler, so `neq`/`notIn`/`missing` keep NULL rows. The legacy params (`status`, `overdue`, `discoveredBy`, `createdFrom/To`, `severity`, `tags`, `targetId`) still work and are marked `@deprecated` in the DTO.
- **A `status` condition in the filter replaces the legacy `status` param** (default `open` included, even an explicit one): `getVulnerabilities` then keeps only the approved base, and drops that base too only when the root logic is `and` and a **top-level** (not in a group) `status` eq/in condition selects `pending_review`/`rejected` (`filterSelectsReviewStatus`). In every other shape the base stays, so those states are unreachable: an OR root (another branch would return proposals unasked, e.g. `status:pending_review OR severity:high` only yields approved high findings), a review status inside a group, and `neq`/`notIn` conditions. Other legacy params (`overdue`, dates, …) still AND with the filter.
- **LIKE inputs are escaped** (`containsLikePattern` from `common/utils/like-pattern.util.ts`): `q` and the filter's `contains`/`notContains` match `%`, `_` and `\` literally.
- **No index covers `firstDetectedDate`** (`created` filter, legacy `createdFrom/To`, `dueAt` for `overdue`): they filter after the workspace/status indexes. Add a `(workspaceId, firstDetectedDate)` index only with an approved migration.
- **Request hardening**: `q`, `tags` and `search` go through `@IsSafeText` (`common/decorators/safe-text.decorator.ts`, on the shared `common/utils/text-hygiene.ts` predicate that the filter-tree values use too: no control characters but TAB, no U+2028/2029, no bidi overrides/isolates, no lone surrogates; ZWJ/ZWNJ stay legal; 255 chars, 50 tags), so `?q=%00` is a 400 instead of a Postgres error. `page` (integer 1..10000) and `limit` (integer 1..100) come from `GetManyBaseQueryParams` (`1e300`, `1.5`, `abc` are 400); `getActivity` puts `LIMIT`/`OFFSET` into its SQL text, so it takes them from `pageWindow` (clamped safe integers). `createdFrom`/`createdTo` are strict ISO dates (`@IsIsoDate`: week/ordinal dates and `2026-02-30` are 400, they would be an Invalid Date bound). `sortBy` is an allow-list (`VULNERABILITY_SORT_COLUMNS` in `dto/get-vulnerability.dto.ts`: `severity` is computed, the rest are `vulnerabilities` columns; `NULLABLE_SORT_COLUMNS` in the service must stay a subset), unknown names are a 400. Filter cost: fields marked `heavy` in `VULNERABILITY_FILTER_SCHEMA` (`status`, `overdue`, and `contains`/`notContains` on `name|tag|host|cve|cwe|affectedUrl`) are capped at `FILTER_LIMITS.heavy` (6) per filter; a heavy list condition (`in`/`notIn`) weighs `1 + floor(distinct values / 4)` (`heavyWeight`), any other heavy op 1. **The legacy params count toward both caps** (20 conditions, 6 heavy): `IsVulnerabilityFilter` passes `legacyVulnerabilityConditions(request)` to `validateFilter`: `q` (name ILIKE, heavy), `overdue=true` (heavy), a legacy `status` other than `all` (heavy; the DEFAULT `open` counts, and it is not counted when the tree has its own `status` condition, since the list ignores it then), `tags`, `severity`, `discoveredBy`, `targetIds`/`targetId`, `createdFrom`/`createdTo` (one condition each). So a tree of 6 heavy conditions plus `q` and `overdue=true` is a 400, and a tree without a `status` condition has 5 heavy conditions left unless the request says `status=all`.
- **Statement timeout**: `getVulnerabilities` runs its `getManyAndCount` under `withStatementTimeout` (`common/utils/statement-timeout.ts`, `LIST_QUERY_TIMEOUT_MS`, default 10 s PER STATEMENT: `getManyAndCount` with joins and `take` is up to 3 statements in the transaction, so a list can take ~3x the budget while holding one of the 30 pooled connections); a cancelled query is an `InvalidInputError` (400, "filter too expensive"). The enrichment queries after it are not covered.
- AI proposals (`pending_review`, `rejected`) never count as findings. They show only under `status=pending_review|rejected`. Their fingerprints start with `ai-`, so they can never collide with a scanner fingerprint.
- Auto-close: only a later scan with the **same** `scanScopeKey` (asset + tool + service + inputs + config + profile) can count a miss. Findings with a null key (AI, manual, older rows) are never auto-closed, and a fix claim on them is recorded as `not_verifiable_by_scan`. `onScanJobCompleted` runs from `onJobResultSynced`, the listener of `JOB_RESULT_SYNCED_EVENT` (`jobs-registry/job.events.ts`) that `JobResultProcessor` emits and awaits; it ignores non-vulnerability jobs and logs its own failure. This module does not inject anything from the processor side.
- Re-detection is the ingest's `ON CONFLICT ("fingerprint")` clause (`rescanConflictClause` in `data-adapter.service.ts`). It moves fixed → resurfaced and clears the fix and fix-claim columns. It never touches rows under review.
- Bulk review runs the single-id `approve`/`reject` per id, each in its own transaction. Ids missing from the workspace or no longer pending come back under `skipped`; any other error stops the batch and keeps what was already decided. Bulk approve keeps each proposed severity.
- The `PROPOSED` and `VERIFIED_BY_AI` events carry `data.proposalToolCallId`, the id of the `propose_vulnerability` call itself, and `data.evidenceVerdict`; the cited calls stay in `vulnerability_sources.toolCallIds`.
- **Evidence check.** `propose` looks up each `evidence.citations[]` `{runId, quote}` in the conversation's stored tool output (Redis `agent:tool-output:<conversationId>:<runId>`, key from `agents/tools/tool-output-store.ts`, 1 h TTL) and writes the result to the agent source's `evidence.check` (`verdict` `evidence_checked|unverified|output_expired`, per-citation `status`, `line`, `excerpt`). Matching is whitespace-normalized and case-sensitive. The check runs once, at propose time; the excerpt is what the reviewer sees after the output expires. It never blocks or changes the proposal, and the server's `check` always replaces one sent by the caller. No column: it lives in the `evidence` jsonb, so older rows simply have no `check`.
- Dismiss is only for approved findings, and an active dismissal gives 400. Risk acceptance needs a future `expiresAt` within `riskAcceptMaxDays`.

## Coupling

- No import of `AgentsModule`: AI analysis runs through `VulnerabilityAnalyzerRegistry` (`vulnerability-analyzer.ts`, exported), in which the agents module's `VulnerabilityAnalyzerAdapter` registers itself on init (`get()` throws if nothing registered). Agents depends on this module: `VulnerabilityReviewService` (`propose_vulnerability`) and `VulnerabilitiesService`. `VulnerabilityReviewService` injects the global `RedisService` and reads the agents' tool-output keys (`toolOutputKey`).
- Imports `NotificationsModule`, `JobsRegistryModule` (`JobsRegistryService`, `WorkflowRunnerService`), `ToolsModule` and `WorkflowsModule`. Uses the global `EventBridgeService`. Registers the `Target` repository itself.
- `scan` runs the first job of `vulnerability_scan_basic.yaml` (nuclei) for host targets, and the whole `repository_scan.yaml` for GIT_ORG targets. Both workflows must exist in the workspace, or the call returns 404.
- Writers outside: `DataAdapterService` inserts and upserts findings, `vulnerability_events` (`DETECTED`) and `vulnerability_sources`, and publishes `vulnerability.detected` / `vulnerability.resurfaced`.
- The list reads `issue_links` / `issues` with raw SQL (`openIssues`). The issues lane consumes `vulnerability.detected|resurfaced|fixed`. Projects, reports, statistic, search, comments, target overview and attack-surface-query (`vulnerabilities` resource, uses `approvedVulnerabilityCondition` / `openVulnerabilityCondition`) all query `vulnerabilities` directly.

## Gotchas

- `analyzeVulnerability` sets `analyzeStatus = RUNNING` before it enqueues. A lost job leaves it RUNNING, and later calls get 400 unless `forceRerun` is sent. A `DONE` result is returned from the column without re-running.
- The analysis job payload carries vulnerability fields, not just ids. Keep it small.
- Raw `UPDATE … RETURNING` results go through `returnedRows`, because the pg driver returns `[rows, count]` for those.

## Testing

Unit specs: `evidence-check.spec.ts`, `vulnerabilities.service.spec.ts`, `vulnerability-activity.spec.ts`, `vulnerabilities.controller.spec.ts`, `vulnerability-lifecycle.service.spec.ts`, `vulnerability-review.service.spec.ts`, `vulnerability-filter.spec.ts`, `dto/vulnerability-dtos.spec.ts`, `vulnerabilities.lifecycle-api.spec.ts`. E2E: `core-api/test/vulnerability-lifecycle.e2e-spec.ts`, `vulnerability-fast-scan.e2e-spec.ts`.
