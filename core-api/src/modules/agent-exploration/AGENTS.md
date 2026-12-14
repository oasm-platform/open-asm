# agent-exploration module

The exploration graph an autonomous agent run builds toward a goal: one task per run, intents the planner dispatches, facts and findings the workers record, operator hints, all anchored to OASM assets. It has no LLM, no queue processor and no HTTP route; the agents module drives it through `ExplorationService`. It owns the producer of the planner queue.

## Layout

- `domain/`: pure code, no I/O.
  - `exploration-task.aggregate.ts`: `ExplorationTask`, the aggregate root (nodes and edges live inside it). Throws `DomainError`s (planner-only intents, claimed-only facts, node and intent caps, final end state). `restore(snapshot)` rebuilds a persisted task without events.
  - `lineage.ts` (`resolveParents`), `goal-proof.ts` (`checkGoalProof`), `stagnation.ts` (`detectStagnation`), `anchor-scope.ts` (`resolveAnchors`), `budget.ts` (defaults), `node-kind.ts` (kinds and statuses).
  - `exploration.repository.ts`: `ExplorationRepository`, an abstract class used as the DI token.
- `application/exploration.service.ts`: `ExplorationService`. `exploration.events.ts` has the event names. `exploration-settings.ts` is the port for the workspace flag. `in-memory-exploration.repository.testing.ts` is the spec double.
- `infrastructure/`: `TypeOrmExplorationRepository` (+ `exploration.mapper.ts`), `WorkspaceExplorationSettings` and `planner-wake.scheduler.ts` (`PlannerWakeScheduler`, the BullMQ producer).
- `entities/`: `AgentExplorationTask`, `AgentExplorationNode`, `AgentExplorationEdge`, `AgentExplorationAnchor`.

## Public surface

Exports `ExplorationService` and `PlannerWakeScheduler`. `ExplorationService` methods (all scoped by `workspaceId`): `start`, `dispatchIntent` (planner), `claimIntent`, `attachSubagent`, `releaseClaim`, `endIntent` (`done | failed | cancelled`, a repeat is `changed: false`), `cancelIntent`, `addFact`, `addFinding`, `addHint`, `anchor`, `proveGoal`, `end` (also calls off every open or claimed intent and returns the subagent ids to stop), `getTask`, `markPlanned`, `recordUsage`, `clearPlannerFailures`, `setPlannerTodos`, `listIntents`, `getIntent`, `overview`, `listGraph` (page of at most 200 nodes, no `data`, summary cut), `assetSummaries` (summary fields only), `taskOfConversation`, `runningTaskOfConversation`, `isRunning`, `isEngineEnabled`, `listRunningTasks`, `listClaimedIntents`, `requeueStaleIntents`. No tool, route or gRPC method here: the agents module has them.

**Queue.** `BullMQName.AGENT_EXPLORATION_PLANNER`, registered here (producer) and in the agents module (processor). `PlannerWakeScheduler` listens to `started` and `graph-changed` and adds a job `wake` `{ taskId, workspaceId }` with `{ delay: 3000, deduplication: { id: 'planner:<taskId>', ttl: 3000, extend: true, replace: true } }` (`PLANNER_DEBOUNCE_MS`): a burst of changes is one wake. A task that is not running never gets one (`isRunning`), `ended` drops the pending wake, and a wake that fails is logged, never thrown (the boot sweep in the agents module wakes every running task). `rewake` frees the dedup key first, because a job that is no longer delayed is not replaced: the processor calls it after losing the lease.

Events, in process on `EventEmitter2` (wildcard), payload `ExplorationEventPayload` (`type`, `taskId`, `workspaceId`, `data`), emitted only after the write committed: `agent-exploration.started`, `.intent-dispatched`, `.intent-claimed`, `.intent-ended`, `.ended` and `.graph-changed`. Several graph changes of one write collapse into one, emitted last. A throwing listener is logged and never fails the write. Consumers: `PlannerWakeScheduler` here; `IntentWorkerDispatcher` and `ExplorationUpdateNotifier` in the agents module.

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
9. `checkGoalProof` accepts a goal only with findings of this task whose lineage reaches the goal (`reachesGoal`, a walk back over the edges) and whose evidence verdict is `evidence_checked`. `ExplorationService.proveGoal` is the only caller. The verdict is read from the finding node's `data.evidenceVerdict`, which only the `propose_vulnerability` hook writes (from the review service's own check, never from model input); a fact carrying the same key is refused as `not a finding`. A refusal changes nothing and returns the reason; success cancels every other intent and ends the task `proven`.

Beyond the plan's list:

- **Tenant scoping.** Every service method loads the task and compares its workspace; another workspace's task is `NotFoundError`, same as a missing one. `start` also checks the conversation is in the workspace.
- **Optimistic writes.** `save` updates the task `WHERE id AND version`, so a stale aggregate gets `ConflictError`. `ExplorationService.mutate` reloads and applies the change again, up to 5 times, so parallel workers' writes all land.
- **Flag.** `start` throws `ForbiddenError` when `workspaces.settings.agents.explorationEngine` is `false` (a workspace admin turned it off). It is on by default: a missing key reads as `true`. Only `start` checks it (the agents module also reads `isEngineEnabled` to offer `start_exploration`).
- **Usage and planning marks.** `recordUsage` counts after the end too (the round that proved the goal and the workers still settling were paid for); `markPlanned` and `clearPlannerFailures` do nothing after it. `markPlanned(v)` never passes `graphVersion` and never goes back.
- **Claims are graph changes.** A claim raises `graphVersion` (invariant 6), so a planner round that dispatches intents is followed by one more wake once they are claimed, and that round does call the model. Only a round with nothing since `lastPlannedVersion` is idle.
- **Ending intents.** `endIntent` on an intent already `done | failed | cancelled` is a no-op, and on a task that ended it is `changed: false`, so a late worker report never fails. `releaseClaim` (a worker that never started) reopens the intent without waking the planner, or fails it.
- **Caps.** 2,000 nodes and 300 intents per task (aggregate); titles 500 chars, summaries 4,000, node `data` 16,000 serialized, 500 anchors per call, 10,000 scope assets. `overview` stays within 12,000 characters of titles and summaries, newest nodes first, and says `truncated`.

## Coupling

- Imports `AssetsModule` (`AssetsService.assetRepo`: read only). It never imports agents or vulnerabilities; the agents module imports this one and passes `vulnerabilityId` as a bare id. No `forwardRef`, no foreign entity registered. `architecture.spec.ts` lists `modules/agent-exploration -> modules/assets`.
- `WorkspaceExplorationSettings` reads the flag through `WorkspacesService.getAgentSettings` (`WorkspacesModule` is global; an unknown workspace reads as off). `architecture.spec.ts` lists `modules/agent-exploration -> modules/workspaces`.
- The agents module imports this one (`modules/agents -> modules/agent-exploration`). The queue is registered in both modules.
- `TypeOrmExplorationRepository.conversationInWorkspace` reads `agent_conversations` with raw SQL for the same reason (no import of the agents module).
- `assets/AGENTS.md`: anchors cascade from `assets`.

## Gotchas

- `save` and the claim statements lock the task row and the intent rows in different orders, so two writers can deadlock. The repository reads Postgres `40P01` / `40001` as a lost optimistic write: `save` throws `ConflictError` (the service retries), `claimIntent` returns null, `requeueStaleIntents` returns `[]` (the next sweep runs it).
- `GraphNode.version` is the intent row's version, not the task's. A claim through `ExplorationRepository.claimIntent` does not touch an already loaded aggregate; reload it.
- `save` diffs against what `load` returned (a `WeakMap` in the repository), so only an aggregate that was loaded or saved by the same repository instance is diffed; a fresh `ExplorationTask.start` is inserted whole.
- The migration generator diffs the whole schema; this module's migration was trimmed to its four tables, so a regenerated one may show unrelated drift.

## Testing

Colocated specs under `domain/`, `application/` and `infrastructure/` (`planner-wake.scheduler.spec.ts` pins the job options) (the service spec runs on `InMemoryExplorationRepository`, the adapter spec on a mocked `DataSource`). `test/agent-exploration-graph.e2e-spec.ts` runs the real SQL on Postgres: lineage fallback persisted, one winner among concurrent claims, optimistic conflict, stale-claim sweep, anchors cascading from assets, coverage, and workspace isolation. `test/agent-exploration-engine.e2e-spec.ts` runs the whole engine with the LLM replaced by scripts: planner dispatches two intents, each is claimed once and served by its own worker, facts and a finding with checked evidence are written, `prove_goal` ends the task, and a round whose version was already planned makes no model call.
