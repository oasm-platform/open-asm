# agent-exploration module

The exploration graph an autonomous agent run builds toward a goal: one task per run, intents the planner dispatches, facts and findings the workers record, operator hints, all anchored to OASM assets. It has no LLM, no queue processor and no HTTP route; the agents module drives it through `ExplorationService`.

## Layout

- `domain/`: pure code, no I/O.
  - `exploration-task.aggregate.ts`: `ExplorationTask`, the aggregate root (nodes and edges live inside it). Throws `DomainError`s (planner-only intents, claimed-only facts, node and intent caps, final end state). `restore(snapshot)` rebuilds a persisted task without events.
  - `lineage.ts` (`resolveParents`), `goal-proof.ts` (`checkGoalProof`), `stagnation.ts` (`detectStagnation`), `anchor-scope.ts` (`resolveAnchors`), `budget.ts` (defaults), `node-kind.ts` (kinds and statuses).
  - `exploration.repository.ts`: `ExplorationRepository`, an abstract class used as the DI token.
- `application/exploration.service.ts`: `ExplorationService`. `exploration.events.ts` has the event names. `exploration-settings.ts` is the port for the workspace flag. `in-memory-exploration.repository.testing.ts` is the spec double.
- `infrastructure/`: `TypeOrmExplorationRepository` (+ `exploration.mapper.ts`) and `WorkspaceExplorationSettings`.
- `entities/`: `AgentExplorationTask`, `AgentExplorationNode`, `AgentExplorationEdge`, `AgentExplorationAnchor`.

## Public surface

Exports `ExplorationService` only. Methods (all scoped by `workspaceId`): `start`, `dispatchIntent` (planner), `claimIntent`, `addFact`, `addFinding`, `addHint`, `anchor`, `overview`, `end`, `requeueStaleIntents`. No tool, route, queue or gRPC method yet.

Events, in process on `EventEmitter2` (wildcard), payload `ExplorationEventPayload` (`type`, `taskId`, `workspaceId`, `data`), emitted only after the write committed: `agent-exploration.started`, `.intent-dispatched`, `.intent-claimed`, `.ended` and `.graph-changed`. Several graph changes of one write collapse into one, emitted last. A throwing listener is logged and never fails the write. Nothing consumes them yet (the planner wake-up is the next phase).

## Data model

All four tables are new in migration `AddAgentExplorationGraph`; time columns are `timestamptz`.

- `agent_exploration_tasks`: `conversationId` FK -> `agent_conversations` CASCADE (a uuid, like the conversation's id); `status` (`running | proven | exhausted | budget_exhausted | stopped | failed`); `graphVersion` and `lastPlannedVersion` (bigint, read back as numbers by `counterTransformer`); `budget`, `usage`, `plannerTodos` (jsonb); `maxWorkers`; `version` (optimistic lock). Partial unique index `UQ_agent_exploration_tasks_running_conversation` (one running task per conversation); `(workspaceId, status)`.
- `agent_exploration_nodes`: `kind` (`goal | intent | fact | finding | hint`), `actor`, `title` (500), `summary`, `data` (jsonb). `subagentId` has no FK (like the notebook). `vulnerabilityId` FK -> `vulnerabilities` SET NULL. Intent-only: `status`, `claimedBy`, `claimedAt`, `attempts`, `version`. Indexes: `(taskId, kind, createdAt)`, the partial frontier index (open intents), `subagentId` where not null.
- `agent_exploration_edges`: PK `(fromId, toId, kind)`, `kind` = `spawns | yields | derived_from | proves`; `taskId`, `fromId`, `toId` all CASCADE.
- `agent_exploration_anchors`: PK `(nodeId, assetId)`; `nodeId` and `assetId` (-> `assets`) CASCADE. `taskId` is denormalized, with no FK, so coverage needs no join.
- The goal node's `data` holds the scope snapshot (`{ scopeAssetIds }`) when the run started with one; there is no scope column.
- The entities reach `AgentConversation`, `Vulnerability` and `Asset` by entity name (`@ManyToOne('Asset', ...)`), not by import, so this module never imports the agents or vulnerabilities modules.
- No secret columns: a sensitive operator answer is never stored.

## Invariants

1. A task has exactly one `goal` node, created with it.
2. Only the planner creates `intent` nodes; workers create `fact` and `finding`; the operator creates `hint`.
3. An intent's parent must be a `fact` or `finding` of the same task. An invalid or missing parent falls back to the goal and the result says `lineageFallback: true`. Edges always point from older to newer, so there are no cycles.
4. A `fact` needs a `yields` edge and a `finding` a `proves` edge from a `claimed` intent of the task.
5. An anchor needs an asset of the task's workspace that is inside the scope snapshot (no snapshot: the whole workspace). Anything else is dropped and reported in `rejectedAssetIds`; ids that are not UUIDs never reach the database.
6. A claim is one compare-and-set statement (`open -> claimed` while `version` matches and the task runs). The same statement moves the task's `graphVersion` and `version`. `requeueStaleIntents` returns claims older than a cutoff to `open`, or to `failed` once `attempts` reaches the limit; deciding the cutoff (worker heartbeat) is the caller's job.
7. Every accepted graph write raises `graphVersion` and emits `graph-changed`. A hint after the end is stored but changes nothing.
8. An end state is final; only hints are accepted afterwards, and `anchor` refuses an ended task.
9. `checkGoalProof` accepts a goal only with findings of this task whose lineage reaches the goal and whose evidence verdict is `evidence_checked`. No service method calls it yet.

Beyond the plan's list:

- **Tenant scoping.** Every service method loads the task and compares its workspace; another workspace's task is `NotFoundError`, same as a missing one. `start` also checks the conversation is in the workspace.
- **Optimistic writes.** `save` updates the task `WHERE id AND version`, so a stale aggregate gets `ConflictError`. `ExplorationService.mutate` reloads and applies the change again, up to 5 times, so parallel workers' writes all land.
- **Flag.** `start` throws `ForbiddenError` unless `workspaces.settings.agents.explorationEngine` is `true`. Only `start` checks it.
- **Caps.** 2,000 nodes and 300 intents per task (aggregate); titles 500 chars, summaries 4,000, node `data` 16,000 serialized, 500 anchors per call, 10,000 scope assets. `overview` stays within 12,000 characters of titles and summaries, newest nodes first, and says `truncated`.

## Coupling

- Imports `AssetsModule` (`AssetsService.assetRepo`: read only). It never imports agents or vulnerabilities; the agents module imports this one and passes `vulnerabilityId` as a bare id. No `forwardRef`, no foreign entity registered. `architecture.spec.ts` lists `modules/agent-exploration -> modules/assets`.
- `WorkspaceExplorationSettings` reads `workspaces.settings` with one raw `SELECT`, because `WorkspacesService.getAgentSettings` does not return `explorationEngine` yet. Once `WorkspaceAgentSettingsDto` carries it, switch the adapter to that method.
- `TypeOrmExplorationRepository.conversationInWorkspace` reads `agent_conversations` with raw SQL for the same reason (no import of the agents module).
- `assets/AGENTS.md`: anchors cascade from `assets`.
- `BullMQName.AGENT_EXPLORATION_PLANNER` exists in `common/enums/enum.ts` but no queue is registered or produced to yet.

## Gotchas

- `GraphNode.version` is the intent row's version, not the task's. A claim through `ExplorationRepository.claimIntent` does not touch an already loaded aggregate; reload it.
- `save` diffs against what `load` returned (a `WeakMap` in the repository), so only an aggregate that was loaded or saved by the same repository instance is diffed; a fresh `ExplorationTask.start` is inserted whole.
- The migration generator diffs the whole schema; this module's migration was trimmed to its four tables, so a regenerated one may show unrelated drift.

## Testing

Colocated specs under `domain/`, `application/` and `infrastructure/` (the service spec runs on `InMemoryExplorationRepository`, the adapter spec on a mocked `DataSource`). `test/agent-exploration-graph.e2e-spec.ts` runs the real SQL on Postgres: lineage fallback persisted, one winner among concurrent claims, optimistic conflict, stale-claim sweep, anchors cascading from assets, coverage, and workspace isolation.
