# workers module

Scan worker nodes: join/identity, liveness, listing, the gRPC channels a worker uses (alive, telemetry, tool archives, remote execute, bidirectional `Connect`), and the selection of workers for AI agent commands.

## Layout

- `workers.controller.ts`: HTTP under `workers` plus most gRPC `WorkersService` methods.
- `worker-stream.controller.ts`: gRPC bidi `Connect` (`WorkerStreamController`).
- `workers.service.ts`: join/rejoin, alive, list/detail, the stale-worker sweep, job release, internal-network link, and remote-execute result → Redis.
- `remote-execute-subscribe.service.ts`: in-memory registry of `RemoteExecuteSubscribe` streams, pushes for agent commands and tool runs, and conversation → worker pinning.
- `worker-stream-registry.service.ts`: `Connect` streams of this instance and the Redis fan-out for cancels and job hints.
- `alive-stream-manager.service.ts`: in-memory `Alive` streams. Backs `isOnline`.
- `worker-join-key.service.ts`: one-time join keys, stored only in Redis.
- `worker-telemetry.service.ts`, `worker-telemetry.store.ts` (abstract), `redis-worker-telemetry.store.ts`, `worker-telemetry.types.ts` (normalizer and limits).
- `entities/worker.entity.ts`: `WorkerInstance`.

## Public surface

| Route (`workers/...`) | Permission |
|---|---|
| `POST alive`, `POST join` | `@Public()` (token / apiKey in the body) |
| `POST join-keys`, `POST join-keys/:id/rotate`, `DELETE join-keys/:id` | `workspace.apikey` |
| `GET /` | `worker.read`. Non-admins are forced to `scope=workspace`, and `scope=cloud` returns 403 for them |
| `GET :id` | `worker.read`. A cloud worker (no workspace) is visible only to admins; otherwise 404 |
| `DELETE :id` | `worker.write`; `@PublishEvent(worker.removed)` (persisted audit action). Only a workspace-scoped worker of the caller's workspace; anything else is 404 |

- gRPC `WorkersService` (`src/proto/workers.proto`). `Join`, `Alive` (server stream, refresh every 10 s) and `GetManifest` have no guard. `Storage`, `WorkerTelemetry`, `ConnectInternalNetwork`, `BuiltinToolRegistry`, `RemoteExecuteSubscribe` and `RemoteExecuteResult` use `GrpcWorkerTokenGuard`. `Connect` validates the `worker-token` metadata itself. `ReportEgressHttpLogs` (agent HTTP request logs) is a `WorkersService` method too, but its handler is `AgentHttpLogGrpcController` in the agents module (agents imports this module, so the reverse would be a cycle).
- Events (`EventBridgeService.publishSafely`): `worker.joined` (with `metadata.joinKeyId`), `worker.rejoined`, `worker.disconnected`, `worker.timed_out`. Only workers with a `workspaceId` are announced; cloud workers are skipped. `worker.removed` is the only persisted one, published by the `DELETE :id` decorator.
- Redis keys: `workers:api:<apiKey>` + `workers:api-id:<id>` (join key, TTL 300 s); `oasm:worker:telemetry:v1:<workerId>` (TTL 90 s, `stale` after 30 s); `agent:conv:worker:<conversationId>` (TTL 1 day).
- Redis channels: publishes `remote-execute:results:<sessionId>`; `worker:stream:cancel` and `worker:stream:jobs` (`WORKER_STREAM_CANCEL_CHANNEL` / `WORKER_STREAM_JOBS_CHANNEL`).
- Exports `WorkersService`, `RemoteExecuteSubscribeService`, `GrpcWorkerContext`, `AliveStreamManager`, `WorkerTelemetryService`, `WorkerStreamRegistry`. Not global: imported by `JobsRegistryModule` (`WorkerStreamRegistry`, `GrpcWorkerContext`, and `WorkersService` for `WorkerTokenGuard` / `GrpcWorkerTokenGuard`), `RemoteExecuteModule`, `AgentsModule` and `WorkspaceProxiesModule` (`WorkersService.countUpstreamEligible`).

## Data model

- `workers` (`WorkerInstance`): `token` is stored in plain text and looked up by `IDX_workers_token`. `type` is a `WorkerType`; `scope` is `workspace` or `cloud`; `runMode` is `'cli' | 'node' | null`; `enabledAgentMode`; `upstreamProxyCapable` (default `false`, overwritten on every Join: `JoinRequest.upstream_proxy === true`).
- `name` is what the worker reports on join: `WORKER_NAME`, else its OS hostname. It is trimmed and capped at `WORKER_NAME_MAX_LENGTH` (128). `ipAddress` is the joining peer, resolved through `TRUSTED_PROXIES` (`resolveClientIp`); it may be IPv4-mapped (`::ffff:a.b.c.d`).
- `workspaceId` FK `CASCADE`. `internalNetworkId` FK `CASCADE`: deleting an internal network deletes its workers. `toolId` is set for PROVIDER workers.
- `currentJobsCount`, `toolsCount` and `isOnline` are computed, not columns. Offline workspace registrations are retained by the sweep so their persisted tokens can resume them; they go only through `DELETE :id` (`removeWorker`), the workspace's deletion, or their internal network's. Non-workspace rows are hard-deleted after timeout.

## Invariants

- **Join order** (`WorkersService.join`). (1) A live join key is consumed with `GETDEL`, so it is single-use; it creates a workspace worker, or resumes the token's worker if that worker is already in the key's workspace. (2) A known token resumes its worker. (3) `OASM_CLOUD_APIKEY` creates a cloud worker (`CLOUD` + `BUILT_IN`, no workspace). (4) Anything else is an `RpcException`.
- **Encryption key.** gRPC `Join` may carry `encryption_public_key` (HPKE, DHKEM P-256). It is validated (`isValidEncryptionPublicKey`) and stored base64 in `workers.encryptionPublicKey` for a new worker, or on the first rejoin of a worker that had none (an upgraded worker). A registered key is never replaced: a different key on rejoin is ignored and logged, because a stolen token must not swap in its own key. A worker that lost its key rejoins with a new join key.
- **Upstream proxy capability.** gRPC `Join` may carry `upstream_proxy` (`WorkerJoinDto.upstreamProxy`). `join` stores `upstreamProxyCapable = upstreamProxy === true` on create (workspace and cloud) and on every rejoin, overwriting the stored value (unlike the encryption key): a downgraded build that stops sending it stops being capable. The HTTP `POST join` strips `upstreamProxy` (`{ ...dto, upstreamProxy: undefined }`), so it always stores `false`. A rejoin that drops it from `true` to `false` also calls `GrpcWorkerContext.forget(token)` on this instance. `findUpstreamRouting(workerId)` reads `type`, `upstreamProxyCapable` and `encryptionPublicKey` uncached for jobs-registry dispatch, so the cached entity never decides upstream routing; the downgrade window is closed except for the in-flight race between the rejoin write and the dispatch read. `countUpstreamEligible` reads it too.
- **Rejoin refreshes** `ipAddress`, `runMode` and `name` (a blank reported name keeps the stored one), so a restart with a new `WORKER_NAME` renames the same identity.
- **Worker detail IP/location** (`getWorkerById`): `ipAddress` is returned only when `isPublicIp` holds (loopback, RFC 1918, CGNAT, link-local and ULA are hidden) and is unmapped to IPv4. `location` is looked up per request through `GeoIpService` (no cache, no column); a failed or unknown lookup yields `null` and never fails the request. The list (`getWorkerList`) returns neither.
- **Global worker** means `CLOUD` + `BUILT_IN` (`isGlobalWorker`). PROVIDER workers are cloud-scoped but never global.
- **Agent eligibility** (`servesAgents`): a workspace worker serves its own workspace. A global worker serves agents only if it subscribed with `x-agent-sandbox: 1`. PROVIDER workers never serve agents. `registerWorker` rewrites `enabledAgentMode` on every subscribe.
- **Worker pick order for a conversation** (`pickConversationWorker`): Redis pin → Postgres pin (`agent_conversations.workerId`) → a connected workspace worker → a global one. A new pin is written only after a successful push (`pinConversationWorker`). An out-of-scope pin is cleared. `pushCommandWithConversation`'s optional `beforePush(workerId)` runs with the picked worker before the command is pushed (the agents module writes the HTTP log session there), so nothing the worker reports for the session can arrive first; a throw from it aborts the push, and resolving `false` (session not recorded) sends the command with `interceptTls` false.
- **TLS interception flag.** `pushCommand(workerId, sessionId, command, interceptTls = false)` sets `interceptTls` on the COMMAND event (proto `intercept_tls`); `pushCommandWithConversation` takes it as `opts.interceptTls` on both branches, `pushCommandWithSession` always sends `false`. This module only forwards a boolean: it never reads the workspace setting (no `workers → workspaces` dependency), the agents module's `execute_remote_command` does.
- A `RemoteExecuteResult` is accepted only from the worker the session's last push went to (`isResultFromAssignedWorker`). Sessions with no recorded push are accepted.
- **Worker removal** (`removeWorker`) releases the worker's IN_PROGRESS jobs, then deletes the row, which revokes the token: `validateWorkerToken` and `join` reject it, and the token caches expire within `WORKER_TOKEN_CACHE_MS`. The controller then ends the worker's `RemoteExecuteSubscribe` stream on this instance (`disconnectWorker`); a stream on another replica stays open until the worker drops it, and its `Alive` stream fails on the next 10 s tick.
- **Never return `token`.** `getWorkers` passes `ignoreFields: ['token', 'tool']`, and `getWorkerById` builds its DTO field by field.
- **Job release.** A dropped `Alive` stream releases nothing (`workerDisconnected` only announces it): the worker keeps its session and its running jobs through a core-api restart or a network blip. A rejoin (`fallbackWorkerRejoin`) sets the worker's IN_PROGRESS jobs to PENDING, keeping `workerId`, except the ones in gRPC `JoinRequest.running_job_ids` (UUIDs only, capped at `MAX_REPORTED_RUNNING_JOBS`; the HTTP join sends none). Older workers send no list, so all their jobs are requeued as before. The sweep releases jobs of timed-out workers; workspace registrations remain available for token rejoin, while other registrations are deleted.
- **Sweep.** `@Interval(WORKER_TIMEOUT)` (60 s) runs on every replica with no lock. It releases jobs of workers whose `lastSeenAt` is older than 60 s and that have no `Alive` stream **on this instance**. A stale workspace worker is selected only while it holds an IN_PROGRESS job (an `EXISTS` on `jobs`, with `CAST(id AS text)` because `jobs.workerId` is varchar and TypeORM does not quote an alias followed by `::`), so retained offline identities cost nothing per tick. Workspace registrations, tokens and encryption public keys remain available for authenticated rejoin. Other workers are deleted, with `timed_out` announced only when the delete affected a row; retained workspace workers do not repeatedly emit it. It then runs `resetStuckAndFailedJobs`: IN_PROGRESS jobs of missing workers and FAILED jobs with `retryCount < JOB_MAX_RETRIES` and an asset go back to PENDING. Jobs failed by `JobsRegistryService.failUndispatchableJob` (dispatch refused: upstream proxies, secret release, sealing) carry `retryCount = JOB_MAX_RETRIES` and stay FAILED. It needs no `@Lock`: the replica holding a worker's `Alive` stream ticks every 10 s and writes `lastSeenAt` once it is `LAST_SEEN_WRITE_INTERVAL_MS` (30 s) old, so it never gets older than about 40 s and no replica sees a connected worker as stale; every step is idempotent. `resetStuckAndFailedJobs` already runs as index scans on `IDX_jobs_dispatch` (checked with EXPLAIN). A lock would only add a Redis dependency to the sweep.
- `Storage` serves only files under `<cwd>/public/archived` (a `static/` prefix maps to `public/`). `BuiltinToolRegistry` accepts only `os_arch` matching `^[a-z0-9]+_[a-z0-9]+$`.
- Worker detail lists a connector only when the latest telemetry shows a container for that slug.
- **Upstream proxy eligibility** (`countUpstreamEligible(workspaceId)`): workers of the workspace or `scope = CLOUD`, `type <> PROVIDER`, `upstreamProxyCapable`, `encryptionPublicKey IS NOT NULL`, `lastSeenAt` within 5 min (`UPSTREAM_ELIGIBLE_SEEN_MS`). The workspace-proxies module reads this instead of the `workers` table.

## Coupling

- Imports `ToolsModule` (plain: tools no longer imports this module) and `ConnectorsModule`. Uses the global `GeoIpService` (`src/services/geo-ip`) for the detail location. `WorkersService` injects `ToolsService` (`getBuiltInTools`) and the `Job` repository directly; it no longer injects `JobsRegistryService`. No `forwardRef` anywhere in the module.
- Writes other modules' tables: `jobs` (its own `Job` repository and raw SQL), `network_interfaces` (`connectInternalNetwork`), and `agent_conversations.workerId` (conversation pin).
- Consumers: `remote-execute`, which wraps `RemoteExecuteSubscribeService`. `agents`, which uses `getWorkers(..., { agentWorkspaceId })`, `isAgentWorkerForWorkspace`, `isAgentReady`, and pick/pin. `jobs-registry`, which uses `WorkerStreamRegistry.publishCancel` / `publishJobsAvailable` and `WorkerInstance`. `src/common/guards/` (`GrpcWorkerTokenGuard`, `WorkerTokenGuard`), which uses `validateWorkerToken`. `ToolsService`, which counts workers through its own `WorkerInstance` repository (read model). `workspace-proxies`, which uses `countUpstreamEligible` for its support summary.

## Gotchas

- **The in-memory state is per process**: `RemoteExecuteSubscribeService`, `AliveStreamManager`, `WorkerStreamRegistry.outbound`, `GrpcWorkerContext`. A push succeeds only on the instance that holds the worker's subscribe stream. Results, cancels and job hints cross instances through Redis ("broadcast, holder acts"). `isOnline` reflects only the instance that answers the request.
- `GrpcWorkerContext` caches the `WorkerInstance` per token (`forget(token)` drops one; `WorkersService` injects it for that). `GrpcWorkerTokenGuard` serves a token checked within `WORKER_TOKEN_CACHE_MS` (10 s) from it and looks the rest up again, so a deleted worker, or one that just registered its encryption key, is seen stale on an instance for at most 10 s. Tokens not checked for twice that are evicted. `requireWorker(metadata)` reads it back for the call's token; jobs-registry takes worker identity only from there (HTTP: `WorkerTokenGuard` sets `request.worker`, read with `@CurrentWorker()`).
- `RedisService.subscribe` delivers every message to every callback, so each handler must check its own channel.
- The gRPC loader uses `enums: String`. `mapRunMode` and `handleRemoteExecuteResult` accept both enum names and numbers. Image results are base64-encoded; other result types are UTF-8.
- `Connect` must subscribe to the inbound stream synchronously and uses a `ReplaySubject`. It currently carries only register, heartbeat, `cancel` and `jobsAvailable`. Job pull, results and telemetry stay on their own RPCs.
- `getWorkers` (full entity with tool counts, used by agents) differs from `getWorkerList` (light card row, used by `GET /workers`).
- After changing a proto, run `task proto`.

## Testing

Colocated specs: `workers.service`, `workers.controller`, `worker-stream.controller`, `worker-stream-registry`, `remote-execute-subscribe`, `alive-stream-manager`, `worker-join-key`, `worker-telemetry`, `redis-worker-telemetry.store`.
