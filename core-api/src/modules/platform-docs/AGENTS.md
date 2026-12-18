# platform-docs module

The API reference for workspace API keys: a second, filtered OpenAPI document and Scalar page with only the routes a key may call. Public, served in every environment, no database.

## Layout

- `api-key-operations.discovery.ts`: `ApiKeyOperationsDiscovery.discover()` walks every controller (`DiscoveryService.getControllers()`) and returns `ApiKeyOperation { operationId, permissions }` (`api-key-operation.interface.ts`) for each route open to keys.
- `filter-platform-document.ts`: pure `filterPlatformDocument(source, operations, { title, languages })`; also exports the scheme names `API_KEY_HEADER_SCHEME` / `API_KEY_BEARER_SCHEME` and `LANGUAGE_PARAMETER`.
- `platform-docs.service.ts`: `PlatformDocsService` (logs a warning when operations were discovered but none matched a path, i.e. operation ids that do not follow Swagger's `Controller_method` format; `setSourceDocument(source, { languages })`, `setReferenceRenderer`, `getDocument`, `getReferenceHtml`).
- `platform-docs.controller.ts`, `platform-docs.module.ts` (imports `DiscoveryModule`, exports the service, registered in `combine.module.ts`).
- The wiring is `bootstrap/setup-api-docs.ts` (`setupApiDocs`), called by `main.ts`.

## Public surface

| Route | Notes |
|---|---|
| `GET /api/platform/docs` | Scalar page for the filtered document: dark mode, default authentication `ApiKeyHeader`, title from `info`. `text/html` |
| `GET /api/platform/openapi.json` | the filtered document |

Both are `@Public()` (no session, no key; a key sent anyway is ignored), served in EVERY environment, `@ApiExcludeController()` (in neither document) and never `@ApiKeyAccess()`. Both answer 404 JSON until `setupApiDocs` has run: the controller throws the domain `NotFoundError` (message `Platform API docs are not available`, defined once), so an app that boots the module needs `DomainExceptionFilter` (as `configureApp` registers it; `setup-api-docs.spec.ts` does too) or it answers 500.

## What the filtered document holds

- Exactly the operations `discover()` returns, found by `operationId` (`<ControllerClass>_<method>`, as Nest Swagger names them; the method name is the function's own `name`, which is what Swagger uses). Paths left empty are dropped; `components.schemas` (and any other component kind) are pruned to what is reachable through `$ref` from the kept operations; tags to the ones still used. Better-auth paths never match, so `/api/auth/*` is never in it.
- Discovery uses the rules of `ApiKeyAccessGuard` (`common/guards/api-key-access.guard.ts`): `@ApiKeyOnly()` (MCP; permissions are whatever `@WorkspaceAccess` declares, none for MCP), or `@ApiKeyAccess()` true with at least one `@WorkspacePermissions` key and no `@Roles`; handler overrides class. A route counts only if it has Nest route metadata, so a class-level mark does not list helper methods. Change one place, change the other: `api-key-operations.discovery.spec.ts` compares the set with the guard's verdict, and `test/platform-docs.e2e-spec.ts` with `common/guards/api-key-allowlist.expected.json` (plus `McpController_handleSSE`, `McpController_handleMessage`, `McpController_handleStreamable` and `McpController_handleStreamableDelete`, which are `@ApiKeyOnly()`).
- `info` (title `<APP_NAME> Platform API`, English description built from `API_KEY_HEADER` and `API_KEY_RATE_LIMIT_TEXT` (derived from `API_KEY_MIN_INTERVAL_MS`, also used by `setup-api-docs.ts`): the `x-oasm-api-key` header or `Authorization: Bearer`, one workspace per key, acts as its owner within its scopes, 1 request per second per key on the REST API with 429 + `Retry-After` (MCP is not throttled per second), and a Language section: the `x-custom-lang` header overrides `Accept-Language`; order `?lang=`, header, `Accept-Language`, English), `servers: [{ url: '/' }]`.
- `components.securitySchemes` is REPLACED by `ApiKeyHeader` (apiKey, header `x-oasm-api-key`) and `ApiKeyBearer` (http bearer, `oasm_…`); global `security` is both; every operation's own `security` is removed. No cookie or admin scheme survives.
- The `X-Workspace-Id` header parameter is removed everywhere (case-insensitive, operation and path level): a key fixes the workspace.
- ONE reusable header parameter `components.parameters.Language` (`x-custom-lang`, optional, string `enum` = the shipped languages, which `setupApiDocs` reads from the `src/i18n` folders and passes in; none hard-coded here) is `$ref`-ed from EVERY kept operation. Skipped when the operation (or its path item) already declares that header, case-insensitively. Behaviour is `common/i18n/language-header.resolver.ts`; `test/platform-language.e2e-spec.ts` proves the order on a real key and the document.
- Every operation gets a last description line (`Required permission: \`asset.read\`` / `Required permissions (all of them): …`; a route with none says permissions are checked per call) and `x-required-permissions: string[]`.

## Invariants

- The source document is never mutated (the filter works on a copy); the FULL document is what `main.ts` writes to `.open-api/open-api.json`, so the console client generation does not see this module.
- The Scalar package is ESM-only and Jest does not transform it, so it is NOT imported by the module: `setupApiDocs` passes the renderer in (`setReferenceRenderer`). Specs that import `setupApiDocs` (`setup-api-docs.spec.ts`, `test/platform-docs.e2e-spec.ts`) `jest.mock('@scalar/nestjs-api-reference')` with a handler that answers `res.send(html)`.
- `AuthGuard` reads `@Public()` from the handler only, so it is on each handler, not the class.
- "Production" is `!isLocalEnv()` (`common/config/runtime-env.ts`): deployed images leave `NODE_ENV` unset, only development and test set it. In production `/api/docs` (the full reference) is not mounted and answers the standard 404; `/api/platform/*` is always served. The same helper turns off better-auth's own reference page (`openAPI({ disableDefaultReference })` in `modules/auth/auth.ts`; `/api/auth/open-api/generate-schema` stays).

## Coupling

Imports only `common/`. `bootstrap/setup-api-docs.ts` imports the service and the scheme name (the `bootstrap -> modules/platform-docs` entry in `architecture.spec.ts`). `setupApiDocs` must run before `app.init()`/`listen` for the `/api/docs` mount to be reached (`main.ts` does; `configureApp` and the e2e harness never call it).

## Gotchas

- Under the jest SWC (ES5) transform a method named `delete` is compiled as function `_delete`, so Swagger names it `IssuesController__delete` in specs. Discovery follows the function name, as Swagger does, so the two agree in every runtime; the e2e spec normalizes `__delete` when comparing with the snapshot.
- A route with several paths (`@Get(['a', 'b'])`) gets `method[0]`, `method[1]` operation ids from Swagger and would not match; none of the open routes has one (the e2e set check would show it).

## Testing

`filter-platform-document.spec.ts`, `api-key-operations.discovery.spec.ts`, `platform-docs.service.spec.ts`, `platform-docs.controller.spec.ts`, `bootstrap/setup-api-docs.spec.ts`, `core-api/test/platform-docs.e2e-spec.ts`, `core-api/test/platform-language.e2e-spec.ts`.
