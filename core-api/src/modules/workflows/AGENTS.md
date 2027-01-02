# workflows module

Workflow definitions per workspace: a DAG of tool jobs stored as jsonb in `workflows.content`. It also covers the default workflows synced from YAML, and the pure graph logic the run engine (jobs-registry) uses. Registered in `combine.module.ts` and imported by `AssetsModule`, `ProjectsModule` and `VulnerabilitiesModule`.

## Layout

- `workflows.controller.ts`: HTTP routes under `workflows`.
- `workflows.service.ts`: CRUD; every write runs `normalizeContent` and then `assertStepsCanRun`.
- `workflow-graph.ts`: pure DAG logic (no DB, no DI): `jobEntries`, `normalizeWorkflowContent`, `buildWorkflowGraph`, `orderedJobEntries`, `planAdvance`, `reconcileStepStates`, `filterGraphByAssetsDiscovery` (drops passive `subdomains` steps whose declared input is not `host` when assets discovery is disabled; resolve-only `host`-input steps stay, regardless of tool slug), run-step types.
- `workflow-template.service.ts` + `templates/*.yaml`: the default workflows (file names in the `DefaultWorkflow` enum). Copied to `dist` by the `**/*.yaml` asset rule in `nest-cli.json`. `known_host_resolution.yaml` has `on.target: [domain.known-assets-import]` and one resolve-only `dnsx` step (`input: host`); only `TargetsService.importKnownAssets` starts it, not target creation/re-scan. The naabu step of `domain_discovery.yaml` and `ip_address_discovery.yaml` sets `topPorts: "1000"`. A `config` in these templates is only a default: for a run of a default workflow the workspace's default profile wins over it (`createNewJob`). A project workflow created from a template stores that config as the job's `defaults` (projects `jobsFromTemplate`), which also sits under the profile; only the job's `config` wins over it.
- `trigger-workflow.service.ts`: runs a workflow on in-process target events. **Provided by `TargetsModule`, not by this module.**
- `entities/workflow.entity.ts`: the `Workflow` entity plus the content classes `WorkflowContent`, `On`, `ScheduleOn`, `WorkflowJob` (also used as the request DTO shape).

## Public surface

| Route | Permission |
|---|---|
| `GET workflows/templates` | authenticated only (global `AuthGuard`), no workspace; returns template file names |
| `GET workflows`, `GET workflows/:id` | `workflow.read` |
| `POST workflows`, `PATCH workflows/:id`, `DELETE workflows/:id` | `workflow.write` |

- Events (`@PublishEvent`): `workflow.created`, `workflow.updated` (with `changes.name` only on a rename), `workflow.deleted`. The delete config sets no `resourceId` and no `resourceIdFromRoute`, so a successful delete event carries no `resourceId`. `workflow.run.*` events come from jobs-registry, not from here.
- Exports `WorkflowsService` (its `workflowRepository` is public and used by other modules) and `WorkflowTemplateService`.

## Data model

- `workflows`: unique (`filePath`, `workspace`); `content` jsonb; `createdBy` nullable user FK without cascade; workspace delete cascades; `isCanEdit` / `isCanDelete` default true, false for template rows. `JobHistory.workflow` and `ProjectWorkflow.workflow` cascade, so deleting a workflow deletes its runs and project bindings.
- `content.jobs` is canonically a map keyed by job id, and `needs` lists job ids. The legacy array form (id = `name`, else the tool) is still read by `jobEntries` and converted on every write. The HTTP DTO only accepts the map.
- `content.on`: `target` (`<type>.<action>` strings such as `domain.create`), `schedule` (cron list), and the project event keys `project.assets.added`, `project.run.completed`, `vulnerability.detected` (owned by projects, see `projects/workflow-on.ts`).

## Invariants

- jsonb does not keep object key order. Never rely on the order of the `jobs` map: use `orderedJobEntries` / `buildWorkflowGraph`, and compare content with `canonicalJson` (as the template sync does).
- Every write validates the graph (unknown `needs`, cycles) and fails with 400 listing all errors. `assertStepsCanRun` then checks each job's tool category, its `input` kinds, and that the category can scan at least one target type that `on.target` fires for. Partial overlap is allowed. Unknown tools pass (the run reports them).
- `filePath` is an identity, not a path:
  - template rows have `filePath` = template file name, one per workspace;
  - project-owned workflows are `project-<projectId>-<uuid>.yaml` (legacy `group-<projectId>.yaml`);
  - `url-discovery.service.ts` and `VulnerabilitiesService.findScanWorkflow` look up default workflows by `DefaultWorkflow` file name.
- Template sync: `onModuleInit` runs `createDefaultWorkflows` for every workspace on every boot, and `onWorkspaceInitializing` runs it for a new workspace (`@OnEvent(WORKSPACE_INITIALIZING_EVENT, { promisify: true, suppressErrors: false })`, emitted and awaited by `WorkspacesService.createWorkspace`). A row whose content or name differs from the YAML is overwritten, so edits to a template row are lost at the next boot. An invalid template is logged and skipped. `normalizeOn` wraps a string under any `on` key into an array.

## Coupling

- No module dependency on `WorkspacesModule` (the old `forwardRef` cycle is gone): new workspaces reach this module through `WORKSPACE_INITIALIZING_EVENT`, and `TriggerWorkflowService` takes the workspace from the event's `Target` (`payload.workspaceId`; a payload without one is not a target event and is ignored).
- `TriggerWorkflowService` subscribes with `EventEmitter2.onAny` to **every** in-process event. It splits the name at the first dot into (`on` key, action) and runs the first matching workflow of the target's workspace through `WorkflowRunnerService.startRun`, skipping `project-%` and `group-%` workflows. A third emit argument `{ jobRunType: SCHEDULED }` marks scheduled runs; anything else is `MANUAL`. `TriggerOptions.assetIds` (from `target.domain.known-assets-import`) narrows `startRun` to those assets while keeping `targetIds` for target type. A workflow whose workspace is banned is skipped before anything else (logged, still `success: true`). A SCHEDULED trigger is skipped (logged, still `success: true`) while `WorkflowRunnerService.findUnfinishedRun` finds an unfinished run of the same workflow and target. The jsonb query relies on the GIN index from migration `AddPerformanceIndexes`.
- `workflow-graph.ts` is imported by jobs-registry (`workflow-runner.service.ts`, `jobs-registry.service.ts`, `job-history.entity.ts`), projects, statistic and vulnerabilities.
- Projects writes `workflows` rows directly (`ProjectWorkflowsService.create`, `ProjectTriggersService.writeOn`) and saves pipeline edits through `WorkflowsService.updateWorkflow`. The entity file imports projects' `ProjectWorkflow` and `EventTriggerConfig`.

## Gotchas

- `getWorkspaceWorkflow` throws `NotFoundError` when nothing matches, so get, update and delete of a missing or foreign id return 404. The `:id` param goes through `ParseUUIDPipe` (400 on a malformed id).
- The server never checks `isCanEdit` / `isCanDelete`, and `filePath` can be set by the client. The `/workflows` routes can edit or delete template rows and project-owned workflows (the latter bypasses the project's archived check).
- `getManyWorkflows` also lists project-owned workflows. Its `name` filter is a case-sensitive `LIKE` with `%`, `_` and `\` escaped (`ESCAPE '\'`); the DTO caps it at 255 characters.
- List, get (and so update, which returns the saved row) select `createdBy` as `id` and `name` only and never load the `workspace` (its `dek`, settings and ban fields, and the user's email and role, must not reach a response). `workflows.service.spec.ts` (`data exposure`) pins this; do not switch back to `leftJoinAndSelect` or `relations: [...]`.
- The list and get routes are open to API keys (`workflow.read`), so a key can read the whole `content` of every workflow in the workspace.
- `getTemplate(name)` looks a row up by name across all workspaces.

## Testing

`workflows.service.spec.ts`, `workflow-graph.spec.ts`, `workflow-template.service.spec.ts`, `trigger-workflow.service.spec.ts`, `workflows.audit-wiring.spec.ts` (decorator configs), and `templates.contract.spec.ts`. The last one checks every shipped template against the built-in tools and `resources/connectors/manifest.json`, so a template edit can fail it.
