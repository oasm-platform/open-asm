# assets module

Read side of the attack surface: hosts (`assets`), their open ports (`asset_services`), and the HTTP, TLS, tech, IP and DNS facts scans recorded about them. Also manual tags, AI tag suggestions, enable/disable and URL discovery.

## Layout

- `assets.controller.ts`: HTTP routes on `assets`, including the CSV export built in the controller.
- `assets.service.ts`: `AssetsService`: TLS list, tag replace (`updateAssetById`), toggle, `hasPrimaryAsset`, CSV export.
- `asset-tagging.service.ts`: `AssetTaggingService`: AI tag suggestions (`generateServiceTags`). The only part of this module that uses the agents' LLM config and prompts. It keeps thin delegates (`getManyAsssetServices`, `getAssetById`, `getPortAssets`, `getTechnologyAssets`) for agents tools and search.
- `asset-query.service.ts`: `AssetQueryService`: `buildBaseQuery` (tenant scope + filter tree, public: the TLS and export queries use it), `buildHostQuery` (its host-rooted twin for the Hosts tab), the service list with its batch-loaded facets, `getAssetById`, the IP/host/tag/port/URL/technology/status-code tabs (the IP tab reads geo from `ip_geolocations`, see Invariants), and the per-response tech/TLS lookups.
- `asset-graph.service.ts`: `AssetGraphService`: the topology graph (`getAssetGraph`) and the lazy expansion of one asset's services (`getAssetServiceGraph`). Controller only.
- `repository-assets.service.ts`: `RepositoryAssetsService`: lists a GIT_ORG target's repository assets and applies a repository sync's changes (`RepositoryAssetChanges`) in one transaction, ordered renames → updates → inserts → disables for the `(value, targetId)` unique constraint.
- `url-discovery.service.ts`: `UrlDiscoveryService`: starts the `url_discovery` workflow and publishes `asset.url.discovered` when a run ends.
- `asset-filter.ts`: filter-tree schema for the list (`compileAssetFilter`, `legacyParamsToFilter`, fields `host|port|ip|country|tech|url|statusCode|tlsHost|tag|project|isNew|hasServices`; `countryRowFilter` extracts the IP-tab row restriction, see Invariants).
- `fresh-runs.ts`: the single definition of "new" rows (`findFreshRuns`, `freshRunSql`, `isFresh`, and for set-based queries `latestCoveringRunsCte` + `freshRunInCteSql`, used by attack-surface-query).
- `http-response-retention.cron.ts`: `HttpResponseRetentionCron`, optional pruning of old `http_responses` (`HTTP_RESPONSE_RETENTION_DAYS`, off by default; never the response a service points at).
- `dns/`: how an asset's `dnsRecords` are presented. `dns-knowledge.ts` loads and Zod-validates `resources/knowledge/dns-records.json` (type order, host-suffix providers, SPF and verification rules: extend that file, not the code; read from `process.cwd()`, which is `/app` in the image). `dns-record-groups.ts` builds the ordered, annotated groups. `getAssetById` returns them as `dnsRecordGroups` plus `ipAddressDetails`, with ONE best-effort `GeoIpService` lookup (literal IPs only, max 50, 3 s timeout): a failing geo service or knowledge file degrades to plain values.
- `entities/`: one file per table (see Data model). `dto/`: query/response DTOs, `dns-record-group.dto.ts`, `graph.dto.ts`, `tls.dto.ts`.

## Public surface

| Route | Permission |
|---|---|
| `GET assets` (asset **services**, paginated, filter tree), `GET assets/:id` | `asset.read` |
| `GET assets/ip`, `/host`, `/port`, `/url`, `/tech`, `/status-code`, `/tls`, `/tags` (facets) | `asset.read` |
| `GET assets/graph`, `GET assets/:assetId/services` (lazy graph expand) | `asset.read` |
| `GET assets/services/export` (CSV) | `asset.read` |
| `PATCH assets/:id` (tags only), `POST assets/toggle`, `POST assets/service/tag/generate`, `POST assets/url/discover` | `asset.write` |

- Exports `AssetsService` and `RepositoryAssetsService` (`UrlDiscoveryService` is internal).
- No `@PublishEvent` on any route. `UrlDiscoveryService.handleRunEnd` (`@OnEvent(EventTriggerType.WORKFLOW_END)`) publishes `asset.url.discovered` for `url_discovery` runs.
- No agent/MCP tool calls this module any more: the agent reads these tables through `query_attack_surface` (attack-surface-query module), which replaced `enumerate_assets`, `inspect_asset`, `examine_target_assets`, `list_network_ports`, `fingerprint_technologies` and `verify_tls_settings`.

## Data model

- `assets`: unique `(value, target)`; `isPrimary` (the target's own host, or the first IP of a CIDR); `isEnabled` (disabled assets are kept but not scanned); `metadata` jsonb (`RepositoryAssetMetadata` for GIT_ORG repositories); `dnsRecords` json (legacy) next to the `dns_records` table. FK to target CASCADE; `jobHistoryId` SET NULL (provenance only).
- `asset_services`: unique `(assetId, port)`; `isErrorPage`, `screenshotPath`. Cascades from asset.
- `asset_services_tags` (`AssetTag`): `tag`, `assetServiceId` CASCADE, optional `toolId`.
- `http_responses`: many per service; "latest" = newest `createdAt` (index `IDX_http_responses_assetServiceId_createdAt`). `tls`, `tech`, `a`, `resolvers`… on the entity are **not columns**. They are ingest-only fields that `DataAdapterService` splits into `tls_certificates` (unique per response), `http_response_technologies` (unique `(httpResponseId, name, version)`), `ip_observations` (inet, partial uniques per http/asset source), `http_status_codes` (primary + redirect chain).
- `discovered_urls`: unique `(assetServiceId, url)`; `dns_records`: unique `(assetId, recordType, value)`; `ports` (array column; its asset relation is commented out, so there is no FK to assets).
- Cascade asymmetry: deleting a `job_histories` row **deletes** its `http_responses`, `discovered_urls` and `ports`, but only nulls `assets.jobHistoryId` / `asset_services.jobHistoryId`.
- **Tenant columns** (migrations `AddWorkspaceScopeColumns` + `AddWorkspaceScopeConstraints`): every attack surface table (`assets`, `asset_services`, `http_responses`, `http_response_technologies`, `tls_certificates`, `http_status_codes`, `ip_observations`, `dns_records`, `discovered_urls`, `asset_services_tags`, and `vulnerabilities`) has `workspaceId uuid NOT NULL`; `asset_services` and `discovered_urls` also `targetId`. Composite FKs `(parentId, workspaceId) → parent(id, workspaceId)` (and `(…, targetId)`) make them always equal the parent's, on top of the original single-column FKs; the parents carry `UNIQUE (id, workspaceId)`. BEFORE INSERT triggers `asq_fill_scope` copy them from the parent when a writer leaves them NULL. Query indexes `(workspaceId, createdAt DESC, id DESC)` etc. are written with DESC in the migration only.
- `asset_services.latestHttpResponseId` (FK SET NULL) points at the service's newest response, kept by `DataAdapterService.httpResponses`; `assets.lastSeenAt` / `asset_services.lastSeenAt` are bumped whenever a scan reports the host/port.
- Search indexes declared `synchronize: false` on the entities, created in the migration only: GIN `pg_trgm` on `assets.value`, `asset_services.value`, `http_responses.title`, `discovered_urls.url`; GiST `inet_ops` on `ip_observations.ip`.
- RLS is enabled on these tables (policies `asq_tenant` for role `asq_reader`, `asq_others` keeps every other role unchanged; the owner bypasses RLS).
- No soft delete anywhere. There is no delete route; assets go away only with their target.

## Invariants

- Tenant scope is `asset → target.workspaceId`, and `asset_service → asset → target.workspaceId` for services. `buildBaseQuery` applies it to every list and facet; single-row methods join `target` and filter on `workspaceId`.
- **Ids differ by route**: `GET/PATCH assets/:id` and `service/tag/generate` take an `asset_services.id`; `POST assets/toggle` and `GET assets/:assetId/services` take an `assets.id`. The list rows are services, not hosts.
- `PATCH assets/:id` replaces all tags of the service (delete then insert), and returns the parent `Asset`.
- `isNew` and the "new" badges both go through `freshRunSql`: a row is new while the completed run that found it is the latest completed run of that workflow on that target. `freshRunInCteSql` must keep giving the same answer (attack-surface-query e2e compares them).
- Any new writer of these tables should set `workspaceId` (and `targetId` where present) itself; the trigger is the fallback, the composite FK the guarantee.
- The Hosts tab (`getHostAssets`) is rooted at `assets` (`buildHostQuery`, LEFT JOIN `asset_services`), so hosts without services are listed with a count of 0. It leaves GIT_ORG repository assets out and must list the same population the dashboard counts (`StatisticService.getAssetCounts`). Its date range and `isNew` are about the host (`asset.createdAt`, `asset.jobHistoryId`). Service conditions (port, tech, url, statusCode, tlsHost, tag) only match hosts with a matching service, `neq`/`notIn` included (SQL NULL). `hasServices` is the explicit with/without-services switch; on service-rooted tabs it is trivially true.
- **Country filter (`country`, `^[A-Z]{2}$`, ops `eq|neq|in|notIn`)**: at asset level (every tab) it keeps assets with at least one DNS A/AAAA `ip_observations` row whose `ip_geolocations` row is `RESOLVED` and whose `countryCode` matches (`neq`/`notIn` negate that EXISTS: assets with no matching IP). `ip_geolocations` is a global table owned by the ip-geolocation module, written only by it and read here through raw SQL only (no module import, no entity). Never list it without joining `ip_observations` filtered by workspace.
- **IP tab (`getIpAssets`) country semantics are row-level too**: `countryRowFilter(query.filter)` returns one code list per top-level AND `country eq|in` condition; each becomes `INNER JOIN ip_geolocations gf ... gf.status = 'RESOLVED' AND gf."countryCode" = ANY(:ipCountryN)` in the grouped IP query (COUNT and page), so an asset with IPs in US and DE does not list its DE IP under `country eq US`. `neq`/`notIn`, conditions inside a group and an OR root only have the asset-level meaning. The dashboard's `statistic/asset-locations` count for country X equals `total` of `GET assets/ip` with `country eq X` (e2e `assets-country-filter.e2e-spec.ts`); keep the two populations (DNS IPs of assets with at least one service, each IP once, `RESOLVED` rows only: the filter's EXISTS, the IP-tab join and `getAssetLocations` all require it) in step. `getIpAssets` returns `total` as a number (`getManyResponse` casts the COUNT text).
- `GetIpAssetsDTO.geoIp` comes from `ip_geolocations` (LEFT JOIN after grouping), not from `GeoIpService`: non-null only for `RESOLVED` rows, in the legacy `GeoIp` shape with empty strings (0 for lat/lon/offset) for what the table does not store (timezone, district, zip, coordinates). `geoUpdatedAt` is the last lookup time (null while never looked up or without a row), so `geoIp: null` with a `geoUpdatedAt` means "looked up, no location". `getAssetById` / `lookupGeo` (asset detail DNS annotations) still call `GeoIpService` directly.
- List ordering always adds `asset_service.id` (the Hosts tab: `asset.id`) as a tie-breaker. Keep it, or offset pages repeat or skip rows.

## Coupling

- Imports `TechnologyModule` (tech enrichment), `WorkspacesModule`, `StorageModule`, and `WorkflowsModule` + `JobsRegistryModule` (`UrlDiscoveryService`). Uses the global `GeoIpService` (asset detail only), `WorkspaceEncryptionService` and `EventBridgeService`. Reads the `ip_geolocations` table (ip-geolocation module) in raw SQL for the IP tab and the `country` filter, without importing that module. Imported by `TargetsModule`, `IntegrationsModule` (`RepositoryAssetsService`), `StatisticModule`, `SearchModule`, `AgentsModule` and `AgentExplorationModule` (`AssetsService.assetRepo`, read only, to check that an anchor's asset is in the task's workspace and to count coverage). Registers the `Target` (read only: `reScan` and its target writes live in `TargetsService`), `AgentLLMConfig` and `AgentConfig` repositories itself.
- Users of `AssetsService`: `TargetsService` (including `hasPrimaryAsset` for `reScan`), `projects` (`ProjectAssetsService`, `ProjectsController`), `SearchService`, agents tools.
- Writers of these tables outside the module: `DataAdapterService` (`data-adapter/`) ingests every scan result into `assets`, `asset_services`, `http_responses` and the child tables. `TargetsService.createMultipleTargets` inserts the primary/CIDR assets. GIT_ORG repository assets are written here, by `RepositoryAssetsService`, for the integrations module's `RepositorySyncService`. `step-scope.loader.ts`, `StatisticService` and the reports read them directly. `IpGeolocationService` (ip-geolocation module) reads `ip_observations` to find IPs without a geolocation row.
- `project_assets` (projects module) cascades from `assets`.
- `agent_exploration_anchors` (agent-exploration module) has `assetId` -> `assets.id` ON DELETE CASCADE: deleting an asset silently drops its anchors and lowers that task's coverage. The graph nodes stay.
- `attack-surface-query` reads every table here directly (compiled SQL) and imports `fresh-runs.ts`.

## Gotchas

- `getManyAsssetServices` and `getHostAssets` match `value` with `ILIKE` and an escaped pattern (`containsLikePattern`), so `%` and `_` in user input are literal. With no trigram index on `asset_services.value` every miss is a sequential scan.

- `AssetTaggingService.generateServiceTags` only **returns** suggestions and stores nothing, although its Swagger text says it replaces tags. It uses the workspace/user default LLM config (`findDefaultLLMConfig`), `generateText`, and the prompt `agents/prompts/GENERATE_SERVICE_TAGS.md`, read through `PromptRegistry` (`common/utils/prompt-registry.util.ts`), which shares one copy of that folder with the agents module.
- Catalog events `asset.updated` and `asset.enabled_changed` have no publisher. The audit mapping `asset.deleted` → `AssetsController.deleteAsset` points at a method that does not exist.
- Tech strings on list rows are `name:version`. See `technology/AGENTS.md` for why those miss the enrichment cache.
- `POST assets/url/discover` accepts DOMAIN targets only, and returns a message (not an error) when no live HTTP service has been found yet.

## Testing

Unit specs: `assets.service.spec.ts`, `asset-query.service.spec.ts`, `asset-graph.service.spec.ts`, `asset-tagging.service.spec.ts`, `assets.controller.spec.ts`, `repository-assets.service.spec.ts`, `url-discovery.service.spec.ts`, `asset-filter.spec.ts`, `fresh-runs.spec.ts`, `dto/assets-filter.dto.spec.ts`, `entities/discovered-url.entity.spec.ts`. E2E (live DB): `core-api/test/assets-facets.e2e-spec.ts`, `assets-filter.e2e-spec.ts`, `assets-url.e2e-spec.ts`, `assets-host-inventory.e2e-spec.ts` (Hosts tab vs. dashboard count; these call `AssetQueryService` directly), `assets-country-filter.e2e-spec.ts` (country filter and dashboard-vs-IP-tab totals).
