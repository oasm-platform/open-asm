# tools module

The tool catalogue (manifest connectors, provider tools; the built-in list is empty), per-workspace installation, and per-workspace connector config profiles with encrypted secrets.

## Layout

- `tools.controller.ts`: HTTP under `tools`. `tool-config-profiles.controller.ts`: HTTP under `tools/:toolId/config-profiles`.
- `tools.service.ts`: listing with install/readiness flags, install/uninstall, `getAgentTools`, `getToolByNames`, `createTool` (admin).
- `tool-config-profiles.service.ts`: profile CRUD, the single-default rule, `resolveConfigForJob` / `resolveConfigForDispatch` / `assertProfileOwnership`.
- `tool-sync.service.ts`: `ToolSyncService.onModuleInit` syncs built-ins and manifest connectors into `tools`. Not exported.
- `preinstalled-tools.ts`: `installPreinstalledTools(manager, slugs, workspaceId?)`, the one set-based `INSERT … SELECT … ON CONFLICT DO NOTHING` that gives the preinstalled connectors their `workspace_tools` rows (one workspace or all).
- `tool-categories.ts`, `tool-io.ts`, `tool-target-types.ts`: pure helpers (`resolveToolCategory`, `resolveStepInputs`, `resolveToolTargetTypes`, manifest parsing) shared with workflows, projects and jobs-registry.
- `tools-provider/built-in-tools.ts`: `builtInTools` (command templates and result parsers), empty: subfinder/httpx/naabu/screenshot are `preinstalled` connectors in the manifest. The built-in path (sync, dispatch, parsing) is kept; specs `jest.mock` the module with a getter over a test-only list (the export is not configurable, so `jest.replaceProperty` does not work).
- `validators/tool-config-profiles.crypto.ts`: sensitive-field detection, encrypt/decrypt/mask. `validators/tool-config-profiles.validator.ts`: cached AJV validation against the connector `configSchema` (`validateProfileOrThrow`; `validatePartialConfigOrThrow` ignores top-level `required`, used by the agent's project pipeline steps).

## Public surface

| Route | Permission |
|---|---|
| `POST tools/add-to-workspace`, `POST tools/install`, `POST tools/uninstall` | `workspace.write`; install/uninstall publish `tool.installed` / `tool.uninstalled` |
| `GET tools`, `GET tools/installed`, `GET tools/connectors/:slug`, `GET tools/:id`, `GET tools/:id/schema` | `workspace.read` |
| `GET tools/built-in-tools` | no `@WorkspaceAccess`; deprecated |
| `GET/POST tools/:toolId/config-profiles`, `GET :id` | `workspace.read` / `workspace.write` |
| `PATCH/DELETE tools/:toolId/config-profiles/:id`, `POST :id/set-default` | `workspace.write` |

- `GET tools?type=built_in` returns BUILT_IN rows only. "Built-in" for a preinstalled connector is a console label: the response carries `preinstalled: true` (every tool response carries the flag), and the console's Built-in tab filters the unfiltered list on it (`Marketplace` `builtInOnly`). Their `type` stays `connector`, and so does what `display_available_tools` reports.
- `POST /admin/tools` (admin module) calls `ToolsService.createTool`, which creates a `PROVIDER` tool.
- Exports `ToolsService` and `ToolConfigProfilesService`. Not global: imported by `WorkersModule`, `JobsRegistryModule`, `AdminModule`, `AgentsModule`, `ProjectsModule`, `TemplatesModule` and `VulnerabilitiesModule`.

## Data model

- `tools` (`Tool`, does not extend `BaseEntity`): `@Unique(['name'])`. For a connector, `name` is the lowercased manifest **slug**, never the display name. `categories` is a jsonb array of `ToolCategorySpec` with `CHK_tools_categories_not_empty`; order matters, because the first entry is a step's default category. `type` is `BUILT_IN`, `CONNECTOR` or `PROVIDER`. Deleting a tool cascades to its `jobs`, `vulnerabilities` and `assetTags`. `isInstalled`, `isReady`, `hasConfigProfile`, `availableWorkersCount`, `agentTool` and `parser` are not columns.
- `workspace_tools` (`WorkspaceTool`) is the install record, with `isEnabled`. The FK to `tools` is NO ACTION, so these rows must be deleted before the tool. Deleting a workspace cascades. `IDX_wt_toolId_workspaceId` is UNIQUE (migration `1797676064465-UniqueWorkspaceTools`, which first deleted duplicates, keeping the oldest row). `installTool` pre-checks for a friendly error, and a concurrent insert that loses on the index (`isUniqueViolation`) gets the same 400 `Tool already installed in this workspace.`, so only the winner publishes `tool.installed`.
- `tool_config_profiles` (`ToolConfigProfile`): unique `(workspace, tool, name)`. Both FKs cascade. `config` is jsonb with sensitive fields encrypted under the workspace DEK. "One default per workspace+tool" is enforced by the service, not the database. There is no FK to `workspace_tools`. `jobs.configProfileId` is `SET NULL`.

## Invariants

- Connector lookup everywhere is `ConnectorRegistryService.getConnector(tool.name)`.
- **Readiness.** A built-in tool is always installed, ready and an agent tool, with no `workspace_tools` row. A connector is installed when its `workspace_tools` row has `isEnabled`; that includes the ones whose manifest entry has `preinstalled: true` (the former built-ins subfinder/httpx/naabu/screenshot), which get their row when a workspace is created and at every tool sync (see Tool sync). A connector is ready when it is installed and its manifest has no `configSchema`, the workspace has a profile for it, or it is preinstalled (`needsProfile`: preinstalled connectors run on their defaults). `uninstallTool` rejects a preinstalled connector (`Preinstalled tools cannot be uninstalled.`) and keeps its row; that guard is the only preinstalled special case left in installation. `agentTool` means built-in, or manifest `agentTool: true`; `preinstalled` does not imply it (subfinder/httpx/naabu set `agentTool: true` themselves; `screenshot` does not, so the agent never lists it and uses `browser open` for a page view). `hasConnectorWorker(ws, { structuredData })` tells whether the workspace (or cloud) has a registered BUILT_IN node-mode worker (with `structuredConnectorData` when asked), online or not: it is `countBuiltInWorkers(..., { live: false })`, the same query as the live counts without the `WORKER_TIMEOUT` window, because an offline worker keeps its row and a rebooting worker's queue should wait for it; jobs-registry uses it to fail connector jobs at creation instead of leaving them pending. The AI agent ignores `isReady` (`getAgentTools` still computes it): it sets non-secret config inline per run.
- **Worker count.** `getManyTools` reports `availableWorkersCount` for a built-in from the live BUILT_IN workers, and for a preinstalled connector from the live node-mode ones only (`countBuiltInWorkers(workspaceId, true)`): job-dispatch lets only node-mode workers claim connector jobs. A preinstalled connector whose every category is in `STRUCTURED_CONNECTOR_CATEGORIES` (subfinder, httpx; `needsStructuredData`) counts only node-mode workers with `structuredConnectorData`, because dispatch gives those jobs to no other worker.
- **Sensitive fields** are the schema properties with `ui:widget: password`, or whose name matches `/(password|passwd|secret|token|api_?key|access_?key)/i`. They are encrypted at rest and masked (`****…`) in every response.
- **Profile update.** An incoming masked value (`isMaskedValue`) keeps the stored ciphertext. A rename-only update saves without re-encrypting, because re-encrypting would double-encrypt the stored values.
- The first profile for a workspace+tool becomes the default. Deleting the default promotes the oldest remaining profile. `setDefault` runs in a transaction.
- Deleting a profile returns 409 while a job in the workspace or a workflow's `content.jobs` references it.
- `resolveConfigForJob` takes the explicit profile, which must belong to the same workspace and tool (otherwise 404), or else the default profile. It then deep-merges the decrypted inline config. **The result is plaintext.** `sealJobConfig` is its inverse for storage on a job row: it encrypts the schema's sensitive fields that are not ciphertext yet, and returns the same object when there is nothing to seal.
- `uninstallTool` deletes the `workspace_tools` row and the workspace's profiles for that tool in one transaction.

## Tool sync (`ToolSyncService`, every boot)

- Errors are swallowed so a failed sync does not block boot. Each step runs under a Redis `@Lock` (`connector-sync`, `connector-override`, `connector-override-dedup`, `connector-tools-sync`, `provider-tools-sync`, `built-in-tools-sync`).
- Built-ins from `builtInTools` are upserted. A same-named row of another type is never overwritten. `syncConnectorTools` runs BEFORE the built-in orphan cleanup, so a built-in whose slug moved to the manifest is converted in place (same id, so its jobs and pipeline steps survive); only the built-ins still left afterwards and no longer declared are deleted. The cleanup runs only when the connector sync actually read a manifest (it is skipped when another replica holds `connector-sync` or the manifest is unreadable) and never deletes a name that is a manifest slug or in `FORMER_BUILT_IN_TOOLS` (subfinder/httpx/naabu/screenshot, kept even when an older manifest lacks them), because the delete cascades to the tool's jobs. Converting a BUILT_IN row runs in one `DataSource.transaction` (row save plus both job updates), so a failure leaves the row BUILT_IN and the next boot converts it again. It first gives its `screenshot`-category jobs that still have a command and no `inputs` the web URL a new job gets (`{ target }`, scheme of the service's latest good `http_responses` row, default port omitted, as `step-inputs.ts` `webUrl`; a service with no good response keeps `inputs` NULL, so dispatch sends its `host:port`, which the connector rejects as not a URL), then clears `command` on all its jobs that still have one, whatever their status (in-progress and retryable failed jobs return to PENDING on rejoin or in the stale-worker sweep), so they dispatch as connector jobs and the upstream-proxy filter does not take them for built-ins.
- **Preinstalled backfill.** At the end of the locked connector sync, `installPreinstalledTools` inserts the missing `workspace_tools` rows of every `preinstalled: true` connector for every workspace in one statement (`ON CONFLICT ("toolId","workspaceId") DO NOTHING`, so it is idempotent and leaves an existing row, enabled or not, untouched). A failed backfill is logged with `logger.error` and the sync goes on; the next boot retries it. A connector newly marked preinstalled gets rows in all workspaces at the next boot. A connector that stops being preinstalled keeps its rows: it becomes an ordinary installed connector that the workspace can now uninstall. A workspace created after boot gets its rows inside the creation transaction (`ToolsService.onWorkspaceCreating` on `WORKSPACE_CREATING_EVENT`).
- Connectors are read from `<cwd>/resources/connectors/manifest.json`, which is generated by `task sync-connectors`; never hand-edit it. A connector overrides any row with its slug, whatever that row's type. Legacy duplicate rows are merged by rewriting `toolId` in `workspace_tools`, `workers`, `tool_config_profiles`, `jobs`, `vulnerabilities`, `asset_services_tags` and `asset_tags`.
- **A connector that disappears from the manifest is deleted, and the delete cascades to its jobs, vulnerabilities and profiles.** A manifest entry with no supported capability is skipped but still counts as present, so it is not deleted.
- Connectors get `isOfficialSupport` when `author === 'oasm'` and priority `MEDIUM`. Logos are uploaded to storage bucket `system` as `connectors/<slug>.png`.

## Coupling

- Imports `ConnectorsModule` and `StorageModule` (`ToolSyncService`); no dependency on `WorkersModule` (workers depends on tools). Listens to `WORKSPACE_CREATING_EVENT` (`workspaces/workspace.events.ts`, file import only) and writes `workspace_tools` through the event's transaction `manager`. Worker availability per tool is a read model: `ToolsService` reads the `workers` table through its own `WorkerInstance` repository (`countBuiltInWorkers`, `countAvailableWorkersBatch`) and never writes it. Both count only workers seen within `WORKER_TIMEOUT` (`liveWorkersSince`), because offline workspace workers keep their row.
- Used by: jobs-registry (`resolveConfigForJob`, `assertProfileOwnership`, `getToolByNames`, the helpers, `builtInTools`, `maskProfile`), `workflows.service.ts`, `projects/project-workflows.service.ts`, agents (`getManyTools`, `installTool`, `getInstalledTools`, `getAgentTools`, `getToolById`, `ToolConfigProfilesService.list` for `list_tool_config_profiles`), `admin.controller.ts`, `templates.service.ts`, `vulnerabilities.service.ts`, `workspace-proxies.service.ts` (`builtInTools` names, as tools that cannot use upstream proxies; file import only, no module import). `connectors/connector-registry.service.ts` imports the `ManifestCapability` type from `tool-categories.ts`.

## Gotchas

- `getToolByNames` by default (`isInstalled = false`) ignores installation. `WorkflowRunnerService` calls it that way, so a workflow step can dispatch a connector the workspace never installed. With `isInstalled: true` it counts built-ins and an enabled `workspace_tools` row of `workspaceId` only; without `workspaceId` no connector counts as installed (never another workspace's row).
- The profile routes ignore the `:toolId` path param for get/update/delete/set-default. Ownership is checked by workspace only (`findOwned`).
- `addToolToWorkspace` does not load the tool first, so a bad id is an FK error. `installTool` returns 404 instead. Its pre-check is not race-safe either: a concurrent duplicate loses on `IDX_wt_toolId_workspaceId` and the uncaught 23505 becomes a 409 (`DomainExceptionFilter`), not its 400.
- `createTool` checks for duplicates by `name + PROVIDER`, but the database unique constraint is on `name` alone.
- `getManyTools` sorts by `name ASC` unless a non-default, whitelisted `sortBy`/`sortOrder` is passed.

## Testing

`test/preinstalled-tools.e2e-spec.ts` (real DB): rows for a new workspace, idempotent backfill, listing endpoints, `type=built_in`, the uninstall guard. Colocated specs: `tools.service`, `tools.controller`, `tool-config-profiles.service`, `tool-sync.service`, `tool-categories`, `tool-io`, `tool-target-types`, `validators/tool-config-profiles.crypto`, `tools.audit-wiring` (install/uninstall events).
