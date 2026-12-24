# workspace-proxies module

Upstream proxies a workspace routes its scan traffic through (issue #887). Owns the `workspace_proxies` table, the CRUD/toggle routes and the two read-only providers other modules use to gate and seal dispatch.

## Layout

- `workspace-proxies.controller.ts`: `/workspace-proxies` routes and the audit `changes` builders (allow-list `name`, `protocol`, `host`, `port`, `enabled`; import records only `createdCount`, `failedCount` and the created `names`, read from the result).
- `workspace-proxies.service.ts`: `list`, `create`, `importMany`, `update`, `remove`, `setEnabled`, `support`; `toWorkspaceProxyResponse` is the only mapping to a response.
- `workspace-proxy-gate.ts`: `WorkspaceProxyGate.hasEnabledProxies(workspaceId)`.
- `workspace-proxy-dispatch.ts`: `WorkspaceProxyDispatch.enabledForDispatch(workspaceId)` → `UpstreamProxyWire[]` with **decrypted** credentials and header values (`headers` only when the proxy has any).
- `proxy-validation.ts`: `isAcceptableProxyHost`, `credentialProblem`, `headersProblem`, the header name/value patterns the DTO reuses, and the shared error messages.
- `workspace-proxy.constants.ts`: `MAX_PROXIES_PER_WORKSPACE` (50), `MAX_ENABLED_PROXIES` (10), name/host/credential length limits, header limits (20 headers, names up to 128, values up to 1024 characters).
- `dto/workspace-proxy.dto.ts`, `entities/workspace-proxy.entity.ts`.

## Public surface

| Route | Permission | Event |
|---|---|---|
| `GET /workspace-proxies`, `GET /workspace-proxies/support` | `proxy.read` | — |
| `POST /workspace-proxies` | `proxy.write` | `proxy.created` |
| `POST /workspace-proxies/import` | `proxy.write` | `proxy.imported` |
| `PATCH :id` | `proxy.write` | `proxy.updated` |
| `POST :id/enable`, `POST :id/disable` | `proxy.write` | `proxy.enabled`, `proxy.disabled` |
| `DELETE :id` | `proxy.write`; also requires password confirmation for session users | `proxy.deleted` |

Workspace id comes only from `@WorkspaceId()`; `:id` goes through `ParseUUIDPipe`. Enable/disable return the updated `WorkspaceProxyResponseDto`, delete returns `DefaultMessageResponseDto`, import returns `ImportWorkspaceProxiesResultDto` (per-entry `results`, each `error` translated by the controller with `translateErrorMessage`, since the exception filter only translates thrown errors). All six events are `persist: true` (`event-policy.ts`) and listed in `AUDIT_ACTION_CATALOG`; no lane but audit reads the `proxy` domain.

`proxy.write` is a sensitive grant: whoever runs a proxy sees the scan traffic routed through it, so a member holding it can redirect the workspace's scans to a host they control. It is not in any default group except the Admin wildcard.

Exports `WorkspaceProxyGate` and `WorkspaceProxyDispatch`. `WorkspaceProxiesService` is not exported.

## Data model

- `workspace_proxies`: `workspaceId` FK `ON DELETE CASCADE`, unique `(workspaceId, name)` (`UQ_workspace_proxies_workspaceId_name`), `protocol` enum `http|https|socks5`, `host`, `port`, nullable `username`/`password`, nullable `headers` jsonb (`[{ name, value }]`, migration `AddWorkspaceProxyHeaders`), `enabled` default `false`, `createdBy` uuid (no FK).
- A new proxy is always created disabled.

## Invariants

- **Credentials are write-only.** `username`/`password` are ciphertext under the workspace DEK (`WorkspaceEncryptionService`) and both columns are in `SECRET_COLUMNS` (`encryption-upgrade.service.ts`) so key rotation re-encrypts them. Responses expose only `hasCredentials`; never add them to a DTO, log line, event `changes`/`metadata`/`payload` or error message. `redactSecrets` does not strip `username` or URLs, so the controller's `changes` builders are an allow-list, not a filter, and copy a value only if the DTO would accept it: `@PublishEvent` also fires on failed requests with the raw body, where a rejected `host` can be a URL with userinfo.
- **Header values are write-only too.** `headers` keeps names in clear (the response lists them as `headerNames`) and each `value` as ciphertext under the workspace DEK; the column is in `SECRET_COLUMNS` (jsonb, each `value` re-encrypted). The worker sends them on the `CONNECT` to the proxy, so they exist only for `http`/`https`: `headersProblem` refuses them on `socks5`, and `update` refuses switching to `socks5` while headers are stored unless the same request sends `headers: []`. A `headers` list in create/update replaces the stored one (`[]` clears it to `null`); an entry without `value` keeps the stored ciphertext of the same name (case-insensitive, never decrypted) and is refused when no such header is stored. Names must be HTTP tokens other than `Host`, `Proxy-Authorization` (built from the credentials), `Proxy-Connection`, `Content-Length`, `Transfer-Encoding` or hop-by-hop headers, unique case-insensitively; values have no control characters but tab. The DTO checks the format, the service re-checks everything (`headersProblem`), and the worker's `upstream.Proxy.Validate` enforces the same rules. Header names and values are never audited.
- Username and password are set together or not at all; HTTP/HTTPS usernames must not contain `:` (Basic auth), re-checked against the stored username when `update` changes the protocol.
- `host` is validated by `isAcceptableProxyHost` (no loopback, link-local, unspecified, multicast, metadata names, numeric last labels, non-ASCII) in the DTO **and** again in the service, then stored lowercase without a trailing dot.
- `update` writes only the columns the request changes (`repo.update` with a patch, never a whole-entity `save`) and **never** `enabled`. Enabling/disabling goes only through `setEnabled`, which locks the workspace's rows (`pessimistic_write`, `ORDER BY id` so concurrent toggles take the locks in one order and cannot deadlock) and enforces `MAX_ENABLED_PROXIES`. `create` takes the same lock to enforce `MAX_PROXIES_PER_WORKSPACE`.
- **Import is per entry.** `ImportWorkspaceProxiesDto.proxies` is only bounded by the pipe (1..`MAX_PROXIES_PER_WORKSPACE`); `importMany` validates each entry against `CreateWorkspaceProxyDto` (`validate` with `whitelist`, so extra keys such as `enabled` are dropped) and calls `create` for it, sequentially so earlier entries count toward the cap and the name check. A failed entry never stops the others. Its `error` is `Invalid proxy fields: <names>` (property names only), the message of an `isInvalidInput`/`isConflict` error, or `IMPORT_FAILED` for anything else (logged with the index, the error class and any driver code only, never the message or parameters, since an unknown error may carry entry values). A result echoes `name` only when it passes the same `length` check as the DTO's `@Length`.
- Name uniqueness is pre-checked and the unique index decides races (`withNameConflict` maps `23505` to `ConflictError`).
- Every read and write is scoped by `(id, workspaceId)`; a proxy of another workspace is a 404.
- `support()` lists the built-in tools (`builtInTools`, none today) and `egress: direct` connectors as unsupported: they bypass the worker egress proxy, so upstream proxies cannot apply to them. Preinstalled connectors (`subfinder`, `httpx`, `naabu`, `screenshot`) run in containers behind that proxy and are supported.

## Coupling

- Imports `WorkersModule` (`WorkersService.countUpstreamEligible`), `ConnectorsModule` (`ConnectorRegistryService`), reads `builtInTools` from `tools`, and publishes through the global `EventBridgeModule`. `WorkspacesModule` is global (guard + `Workspace` entity).
- Imported by `JobsRegistryModule`: `JobsRegistryGrpcController.mapJobToGrpcJob` and the claim in `JobDispatchService` keep a workspace's jobs away from workers that cannot route them while it has an enabled proxy (the claim reads `workspace_proxies` in SQL; dispatch asks `WorkspaceProxyGate`). `JobsRegistryGrpcController` consumes `WorkspaceProxyDispatch` to seal the enabled proxies into each dispatched job (`Job.sealed` `upstream`, `Job.upstreamRequired`).
- Imported by `AgentsModule` for `WorkspaceProxyGate` only: `AgentTool` refuses its `networkEgress` tools (`run_tool_connector`, `execute_remote_command`, `retrieve_web_page`) while the workspace has an enabled proxy, before the guard and the approval flow.
- **Only `WorkspaceProxyGate` may be injected by agents/MCP code** (it answers a yes/no and touches no secret); `agents/agents-proxy-boundary.spec.ts` fails on any other import from this module, or any mention of `WorkspaceProxyDispatch`, `WorkspaceProxiesService` or `workspace-proxy.entity`, under `modules/agents` or `src/mcp`.
- **`WorkspaceProxyDispatch` is for jobs-registry dispatch only**: it returns plaintext credentials to be sealed into a job. Never log its result; let decrypt errors fail the dispatch.
- Nothing outside this module writes `workspace_proxies`.

## Testing

- `workspace-proxies.controller.spec.ts`: permission metadata per handler, the event per handler, that no `changes` builder carries credentials, and that import translates entry errors.
- `workspace-proxies.service.spec.ts` `importMany`: mixed entries, non-object entries, extra keys, duplicate names in one file, the cap mid-file, unexpected errors, no credential or header value in the result.
- `workspace-proxies.service.spec.ts`, `proxy-validation.spec.ts`, `workspace-proxy-dispatch.spec.ts`, `dto/workspace-proxy.dto.spec.ts`.
