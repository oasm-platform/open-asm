# agent-exploration module

The exploration graph an autonomous agent run builds toward a goal: one task per goal, and the facts, candidates, findings and hints that subagent runs and the operator put in it, all anchored to OASM assets. It has no LLM, no queue processor and no HTTP route; the agents module drives it through `ExplorationService`. The orchestrator (the chat agent) dispatches specialists; the graph only records what they bring back.

## Layout

- `domain/`: pure code, no I/O.
  - `exploration-task.aggregate.ts`: `ExplorationTask`, the aggregate root (nodes and edges live inside it): `recordRunResult`, `applyVerdict`, `addFinding`, `addHint`, `end`. Throws `DomainError`s. `restore(snapshot)` rebuilds a persisted task without events.
  - `subagent-result.ts`: `SubagentResultInput` and its parts (`ResultFact`, `ResultCandidate`, `ResultVerdict`, `RunLinks`), the shape the agents module maps a run's `submit_result` onto. Defined here so this module never imports agents.
  - `signature.ts` (`factSignature`, `candidateSignature`: de-duplication keys), `lineage.ts` (`resolveParents`), `goal-proof.ts` (`checkGoalProof`, `isIndependentlyVerified`, `isSevere`, `normalizeSeverity`, `reachesGoal`), `candidate-raisers.ts` (`candidateRaisers`: the runs that raised a candidate), `anchor-scope.ts` (`resolveAnchors`), `node-kind.ts` (kinds and statuses).
  - `exploration.repository.ts`: `ExplorationRepository`, an abstract class used as the DI token (`load`, `save`, `anchoredAssetIds`, `anchorCells`, `latestTaskOfConversation`, ...).
- `application/exploration.service.ts`: `ExplorationService` (re-exports the `subagent-result` types). `exploration.events.ts` has the event names. `in-memory-exploration.repository.testing.ts` is the spec double.
- `infrastructure/`: `TypeOrmExplorationRepository` (+ `exploration.mapper.ts`).
- `entities/`: `AgentExplorationTask`, `AgentExplorationNode`, `AgentExplorationEdge`, `AgentExplorationAnchor`.

## Public surface

Exports `ExplorationService`. Methods (scoped by `workspaceId` unless noted): `start` (returns `rejectedScopeAssetIds`, see invariant 7), `recordRunResult`, `applyVerdict`, `addFinding`, `addHint`, `anchor`, `prepareAssignment` (read only: which assets and parents a dispatch may keep), `proveGoal`, `end`, `getTask`, `overview`, `listGraph` (page of at most 200 nodes, no `data`, summary cut; a `page` or `limit` that is not a finite number is the default), `assetSummaries` (summary fields only), `coverageCells(taskId, { assetIds? })` (no workspace: the caller loaded the task with `getTask` first), `taskOfConversation`, `runningTaskOfConversation` (null for an id that is not a UUID), `listRunningTasks` (`{ taskId, workspaceId, conversationId }`). There is no workspace switch: the engine is always available in Agent mode. No tool, route or gRPC method here: the agents module has them. No queue: nothing here wakes anything, it only emits events.

Events, in process on `EventEmitter2` (wildcard), payload `ExplorationEventPayload` (`type`, `taskId`, `workspaceId`, `data`), emitted only after the write committed: `agent-exploration.started`, `.graph-changed` and `.ended`. Several graph changes of one write collapse into one, emitted last. A throwing listener is logged and never fails the write. Consumer: `ExplorationUpdateNotifier` in the agents module.

## Data model

Four tables; time columns are `timestamptz`.

- `agent_exploration_tasks`: `conversationId` FK -> `agent_conversations` CASCADE; `status` (`running | proven | exhausted | stopped | failed`); `graphVersion` (bigint, read back as a number by `counterTransformer`); `endReason`; `version` (optimistic lock). Partial unique index `UQ_agent_exploration_tasks_running_conversation` (one running task per conversation); `(workspaceId, status)`; `(conversationId, startedAt)` for `latestTaskOfConversation`. No budget, usage, worker limit or planner state.
- `agent_exploration_nodes`: `kind` (`goal | fact | candidate | finding | hint`), `actor` (`worker | operator | system`), `title` (500), `summary`, `data` (jsonb: `signature`, `result`, `outcome`, `specialist`, `objective`, `ruledOut`, `verdict`, `candidateId`, `source`, `severity`, `evidenceVerdict`, the goal's `scopeAssetIds`). `status` is only set on candidates (`open | confirmed | ruled_out`). `subagentId` (the run that wrote it) has no FK, like the notebook. `vulnerabilityId` FK -> `vulnerabilities` SET NULL. A node has no version of its own. Indexes: `(taskId, kind, createdAt)`, `subagentId` where not null, `vulnerabilityId` where not null (the FK's cascade lookup).
- `agent_exploration_edges`: PK `(fromId, toId, kind)`, `kind` = `yields | derived_from | proves | verifies`; `taskId`, `fromId`, `toId` all CASCADE. Indexes: `toId`, `taskId`.
- `agent_exploration_anchors`: PK `(nodeId, assetId)`; `nodeId` and `assetId` (-> `assets`) CASCADE. `taskId` is denormalized, with no FK, so coverage needs no join.
- The goal node's `data` holds the scope snapshot (`{ scopeAssetIds }`) when the run started with one; there is no scope column.
- The entities reach `AgentConversation`, `Vulnerability` and `Asset` by entity name (`@ManyToOne('Asset', ...)`), not by import, so this module never imports the agents or vulnerabilities modules.
- No secret columns: a sensitive operator answer is never stored.
- All four tables are created by migration `CreateAgentExploration`.

## Invariants

1. A task has exactly one `goal` node, created with it. There is no intent kind: the orchestrator dispatches subagents, the graph records results.
2. Nodes written by a run (`fact`, `candidate`, `finding`, a `hint` from an open question) carry its `subagentId`; an operator hint has none.
3. A run has at most one Result (a node of kind `fact` with `data.result = true`; a finding or hint carrying that key is never taken for one). `recordRunResult` is idempotent per `subagentId`, and a repeat or a task that ended is `changed: false`, never an error.
4. No two facts, and no two candidates, share a `data.signature` (key or text for a fact; assets, class or title and location for a candidate). A matching candidate only gets a `derived_from` edge from the new run's Result (always, even when the run was dispatched on that candidate): that edge is what makes the run a raiser (invariant 5).
5. A candidate is `confirmed` or `ruled_out` only by a run that did not raise it (`applyVerdict`, or `addFinding` with that candidate as parent). The raisers (`candidateRaisers`, derived from nodes and edges, no column) are the run that wrote the candidate (`subagentId`) and every run whose Result has a `derived_from` edge to it (the duplicate report of invariant 4); a candidate handed to a run as its parent (edge from the candidate) does not make that run a raiser. `applyVerdict` throws `ConflictError` for a raiser, `addFinding` links the finding but leaves the candidate `open`. `addFinding` confirms only when the finding's `evidenceVerdict` is `evidence_checked` (the review service checked the proving run's evidence); a finding with `unverified`, `output_expired` or no verdict is still recorded and linked (`proves`) but leaves the candidate `open`. A parent candidate that is already `ruled_out` stays closed and comes back in `ruledOutCandidateIds` of the result. `ruled_out` is final; a `confirmed` one can be re-judged by a retest. The same run repeating its verdict changes nothing. Every `confirmed` and `ruled_out` verdict writes a fact (`Confirmed: ...`, `Ruled out: ...`) that keeps the evidence, linked `candidate -> fact` (`derived_from`) and from the verifier's Result (`yields`); the `verifies` edge comes from that Result, or from the fact when the verifier has none. `addFinding` is idempotent per run and `vulnerabilityId`: a repeat answers `changed: false` with the finding already there and adds nothing, except the first repeat whose evidence the server checked after an unchecked one (the model fixed a quote and proposed again), which adds a new finding. The agents module also restricts which candidate a run's verdict may name (see its `AGENTS.md`).
6. A parent is a node of the same task that is not a hint; anything else falls back to the goal and the result says `lineageFallback: true`. `verifies` and the duplicate-candidate `derived_from` edge go from the newer node to the older one, so cycles exist; `reachesGoal` tolerates them.
7. An anchor needs an asset of the task's workspace that is inside the scope snapshot (no snapshot: the whole workspace). Anything else is dropped and reported in `rejectedAssetIds`; ids that are not UUIDs never reach the database. `start` applies the same rule to its scope: the ids it left out (not UUIDs, another workspace's, past the 10,000 cap) come back in `rejectedScopeAssetIds`; a non-empty scope of which nothing is usable is `InvalidInputError`, and an empty list is no scope (the whole workspace). At most 500 distinct ids are looked at per call (`recordRunResult`, `anchor`, `addFinding`, `prepareAssignment`); the ones past that come back in `rejectedAssetIds` too, never dropped silently.
8. Every accepted graph write raises `graphVersion` once and emits `graph-changed`. A hint after the end is stored but changes nothing.
9. An end state is final; only hints are accepted afterwards, and `anchor` and `prepareAssignment` refuse an ended task.
10. `checkGoalProof` accepts a goal only with findings of this task whose lineage reaches the goal and whose `data.evidenceVerdict` is `evidence_checked`. A finding whose `data.severity` is not explicitly `low`, `medium` or `info` (any case, trimmed; a missing, empty, unknown or longer-than-20-characters rating is severe, `normalizeSeverity`) also needs `isIndependentlyVerified`: a `proves` parent candidate that is `confirmed` by a run that is not one of its raisers (a `verifies` edge from such a run, or a checked finding of such a run). The agents module's `propose_vulnerability` hook passes the stored vulnerability's severity, not the model's. `ExplorationService.proveGoal` is the only caller and cites at most 20 distinct findings (`InvalidInputError` beyond that); `reachesGoal` is linear in the edges. The verdict is written by the `propose_vulnerability` hook through `addFinding` (from the review service's own check, never from model input); a fact carrying the same key is refused as `not a finding`. A refusal changes nothing and returns the reason; success ends the task `proven`.

Beyond the list:

- **Tenant scoping.** Every service method loads the task and compares its workspace; another workspace's task is `NotFoundError`, same as a missing one. `start` also checks the conversation is in the workspace (a conversation or workspace id that is not a UUID is `NotFoundError`); `addFinding` refuses a `vulnerabilityId` that is not a UUID with `InvalidInputError` before the graph decides anything. `coverageCells` is the exception (see Public surface).
- **Optimistic writes.** `save` updates the task `WHERE id AND version`, so a stale aggregate gets `ConflictError`. `ExplorationService.mutate` reloads and applies the change again, up to 5 times, so parallel runs finishing together all land. A no-op (repeat Result, repeat verdict, refused proof) skips the save.
- **Cleaning.** `recordRunResult` cuts every text (titles 500, summaries 4,000, node `data` 16,000 serialized), drops blank entries and keeps at most 50 facts, 50 candidates and 20 open questions per run. `addFinding` and `addHint` drop the caller's `data` keys the graph writes itself (`result`, `signature`, `verdict`, `candidateId`, `ruledOut`, `scopeAssetIds`, `evidenceVerdict`), so a caller cannot forge a Result, a signature, a verdict or the goal's scope. `overview` stays within 12,000 characters of titles and summaries, newest nodes first, and says `truncated`; `openCandidates` lists up to 50 candidates still waiting for a verdict. There is no cap on the number of nodes of a task.
- **Coverage.** `overview` measures `coverage` over one asset set: the frozen scope, else the enabled assets of the workspace. Anchored assets are counted inside that same set (`anchoredAssetIds` of the repository, then a count), so a disabled asset is in neither side.
- **Anchors of a run.** Only facts and candidates named assets by the run are anchored (`coverageCells` counts them per asset, run and kind); a verdict fact takes the candidate's assets.

## Coupling

- Imports `AssetsModule` (`AssetsService.assetRepo`: read only). It never imports agents or vulnerabilities; the agents module imports this one and passes `vulnerabilityId` as a bare id. No `forwardRef`, no foreign entity registered, no BullMQ queue. `architecture.spec.ts` lists `modules/agent-exploration -> modules/assets`.
- The agents module imports this one (`modules/agents -> modules/agent-exploration`).
- `TypeOrmExplorationRepository.conversationInWorkspace` reads `agent_conversations` with raw SQL for the same reason (no import of the agents module).
- `assets/AGENTS.md`: anchors cascade from `assets`.

## Gotchas

- `save` locks the task row, so concurrent writers serialize; Postgres `40P01` / `40001` is read as a lost optimistic write and `save` throws `ConflictError` (the service retries).
- `save` diffs against what `load` returned (a `WeakMap` in the repository): new nodes and edges are inserted, and the only update to an existing node is a candidate's `status`. Only an aggregate that was loaded or saved by the same repository instance is diffed; a fresh `ExplorationTask.start` is inserted whole.
- `applyVerdict` takes a verdict from the verifier's Result: the `verifies` edge goes from it, and the verdict fact (evidence) is written either way.
- `task migration:generate` diffs the whole schema. Entities match the migrations (CI `Migration Drift` job, `scripts/check-migration-drift.sh`), so a generated migration should hold only this module's changes; anything else is drift to fix in the entities, not to delete from the file.

## Testing

Colocated specs under `domain/`, `application/` and `infrastructure/` (the service spec runs on `InMemoryExplorationRepository`, the adapter spec on a mocked `DataSource`). `test/agent-exploration-graph.e2e-spec.ts` runs the real SQL on Postgres (needs the four tables migrated). Run one with `task api:test:one SPEC=src/modules/agent-exploration/<path>.spec.ts`.
