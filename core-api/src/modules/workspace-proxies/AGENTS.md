# workspace-proxies module

Upstream proxies a workspace routes its scan traffic through (issue #887). Owns the `workspace_proxies` table, the CRUD/toggle routes and the two read-only providers other modules use to gate and seal dispatch.

## Layout

- `workspace-proxies.controller.ts`: `/workspace-proxies` routes and the audit `changes` builders (allow-list `name`, `protocol`, `host`, `port`, `enabled`).
- `workspace-proxies.service.ts`: `list`, `create`, `update`, `remove`, `setEnabled`, `support`; `toWorkspaceProxyResponse` is the only mapping to a response.
- `workspace-proxy-gate.ts`: `WorkspaceProxyGate.hasEnabledProxies(workspaceId)`.
- `workspace-proxy-dispatch.ts`: `WorkspaceProxyDispatch.enabledForDispatch(workspaceId)` → `UpstreamProxyWire[]` with **decrypted** credentials.
- `proxy-validation.ts`: `isAcceptableProxyHost`, `credentialProblem` and the shared error messages.
- `workspace-proxy.constants.ts`: `MAX_PROXIES_PER_WORKSPACE` (50), `MAX_ENABLED_PROXIES` (10), name/host/credential length limits.
- `dto/workspace-proxy.dto.ts`, `entities/workspace-proxy.entity.ts`.

## Public surface

| Route | Permission | Event |
|---|---|---|
| `GET /workspace-proxies`, `GET /workspace-proxies/support` | `proxy.read` | — |
| `POST /workspace-proxies` | `proxy.write` | `proxy.created` |
| `PATCH :id` | `proxy.write` | `proxy.updated` |
| `POST :id/enable`, `POST :id/disable` | `proxy.write` | `proxy.enabled`, `proxy.disabled` |
| `DELETE :id` | `proxy.write` | `proxy.deleted` |

Workspace id comes only from `@WorkspaceId()`; `:id` goes through `ParseUUIDPipe`. Enable/disable return the updated `WorkspaceProxyResponseDto`, delete returns `DefaultMessageResponseDto`. All five events are `persist: true` (`event-policy.ts`) and listed in `AUDIT_ACTION_CATALOG`; no lane but audit reads the `proxy` domain.

`proxy.write` is a sensitive grant: whoever runs a proxy sees the scan traffic routed through it, so a member holding it can redirect the workspace's scans to a host they control. It is not in any default group except the Admin wildcard.

Exports `WorkspaceProxyGate` and `WorkspaceProxyDispatch`. `WorkspaceProxiesService` is not exported.

## Data model

- `workspace_proxies`: `workspaceId` FK `ON DELETE CASCADE`, unique `(workspaceId, name)` (`UQ_workspace_proxies_workspaceId_name`), `protocol` enum `http|https|socks5`, `host`, `port`, nullable `username`/`password`, `enabled` default `false`, `createdBy` uuid (no FK).
- A new proxy is always created disabled.

## Invariants

- **Credentials are write-only.** `username`/`password` are ciphertext under the workspace DEK (`WorkspaceEncryptionService`) and both columns are in `SECRET_COLUMNS` (`encryption-upgrade.service.ts`) so key rotation re-encrypts them. Responses expose only `hasCredentials`; never add them to a DTO, log line, event `changes`/`metadata`/`payload` or error message. `redactSecrets` does not strip `username` or URLs, so the controller's `changes` builders are an allow-list, not a filter, and copy a value only if the DTO would accept it: `@PublishEvent` also fires on failed requests with the raw body, where a rejected `host` can be a URL with userinfo.
- Username and password are set together or not at all; HTTP/HTTPS usernames must not contain `:` (Basic auth), re-checked against the stored username when `update` changes the protocol.
- `host` is validated by `isAcceptableProxyHost` (no loopback, link-local, unspecified, multicast, metadata names, numeric last labels, non-ASCII) in the DTO **and** again in the service, then stored lowercase without a trailing dot.
- `update` writes only the columns the request changes (`repo.update` with a patch, never a whole-entity `save`) and **never** `enabled`. Enabling/disabling goes only through `setEnabled`, which locks the workspace's rows (`pessimistic_write`, `ORDER BY id` so concurrent toggles take the locks in one order and cannot deadlock) and enforces `MAX_ENABLED_PROXIES`. `create` takes the same lock to enforce `MAX_PROXIES_PER_WORKSPACE`.
- Name uniqueness is pre-checked and the unique index decides races (`withNameConflict` maps `23505` to `ConflictError`).
- Every read and write is scoped by `(id, workspaceId)`; a proxy of another workspace is a 404.
- `support()` lists built-in tools and `egress: direct` connectors as unsupported: they bypass the worker egress proxy, so upstream proxies cannot apply to them.

## Coupling

- Imports `WorkersModule` (`WorkersService.countUpstreamEligible`), `ConnectorsModule` (`ConnectorRegistryService`), reads `builtInTools` from `tools`, and publishes through the global `EventBridgeModule`. `WorkspacesModule` is global (guard + `Workspace` entity).
- Imported by `JobsRegistryModule`: `JobsRegistryGrpcController.mapJobToGrpcJob` and the claim in `JobDispatchService` keep a workspace's jobs away from workers that cannot route them while it has an enabled proxy (the claim reads `workspace_proxies` in SQL; dispatch asks `WorkspaceProxyGate`). `WorkspaceProxyDispatch` is not consumed yet (sealing proxies into jobs comes with worker support).
- Imported by `AgentsModule` for `WorkspaceProxyGate` only: `AgentTool` refuses its `networkEgress` tools (`run_tool_connector`, `execute_remote_command`, `retrieve_web_page`) while the workspace has an enabled proxy, before the guard and the approval flow.
- **Only `WorkspaceProxyGate` may be injected by agents/MCP code** (it answers a yes/no and touches no secret); `agents/agents-proxy-boundary.spec.ts` fails on any other import from this module, or any mention of `WorkspaceProxyDispatch`, `WorkspaceProxiesService` or `workspace-proxy.entity`, under `modules/agents` or `src/mcp`.
- **`WorkspaceProxyDispatch` is for jobs-registry dispatch only**: it returns plaintext credentials to be sealed into a job. Never log its result; let decrypt errors fail the dispatch.
- Nothing outside this module writes `workspace_proxies`.

## Testing

- `workspace-proxies.controller.spec.ts`: permission metadata per handler, the event per handler, and that no `changes` builder carries credentials.
- `workspace-proxies.service.spec.ts`, `proxy-validation.spec.ts`, `workspace-proxy-dispatch.spec.ts`, `dto/workspace-proxy.dto.spec.ts`.
