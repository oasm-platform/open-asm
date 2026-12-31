<!-- intent-skills:start -->
## Skill Loading

Before substantial work:
- Skill check: run `npx @tanstack/intent@latest list`, or use skills already listed in context.
- Skill guidance: if one local skill clearly matches the task, run `npx @tanstack/intent@latest load <package>#<skill>` and follow the returned `SKILL.md`.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.
<!-- intent-skills:end -->

# Open-ASM Agent Quick Reference

**Critical**: this file contains only non-obvious, repo-specific facts an agent would otherwise get wrong. Generic language/framework advice is intentionally omitted.

## Hard Rules (read before touching anything)

1. **All commands go through `task` from the repo root.** Never `npm run`, `pnpm run`, `npx <bin>`, or raw `go test/go build/go vet`. The taskfiles carry the RAM/CPU limits and transform config that raw scripts bypass (`task lint` is sequential, `task test` uses `--maxWorkers=50% --workerIdleMemoryLimit=512MB` + SWC). If a needed entry is missing, **add it to the taskfile** — do not invoke the raw script.
2. **Never create or hand-write a database migration.** See [Database Migrations](#database-migrations--hard-rule) — this is the single most-violated rule in this repo. No permission, no migration file.
3. **Never run the TypeORM CLI, `psql` DDL, or any schema command directly.** Schema work happens only through `task migration:*`.
4. **Never hand-edit generated code**: `console/src/services/apis/gen/`, `console/src/routeTree.gen.ts`, `worker/internal/gen/`, `.open-api/*`, `core-api/resources/connectors/manifest.json`. Change the source, re-run the generator. (`.open-api/` is generated and gitignored — see gotcha 7.)
5. **Never commit `.env`** (gitignored). Copy from `*/example.env` / `worker/.example.env` via `task init` (the worker one is manual).
6. **Ask before scope-creep.** Schema changes, new public API contracts, dependency bumps, and CI/workflow edits need explicit user sign-off — do not add them "while you're in there".
7. **Every core-api module has its own `AGENTS.md`, and it changes with the module.** See [Module AGENTS.md](#module-agentsmd--required-per-module). Creating a module under `core-api/src/modules/` means creating its `AGENTS.md`. Changing a module's routes, entities, events, queues, exports, cross-module wiring or invariants means updating its `AGENTS.md` in the same change.
8. **`.agents/skills/*` is third-party and hash-pinned in `skills-lock.json`** (synced by `npx @tanstack/intent`). Several of those skills tell you to run `npm run test` / `npm run lint` — ignore that, hard rule 1 wins. Never edit files under `.agents/skills/`; they are overwritten on the next sync.

## Pull Request Size

There is no line limit for agents. The `pr-size` workflow (`.github/workflows/pr-size.yml`) only posts a sticky bot comment: it counts additions + deletions, skipping lockfiles, generated code, migrations, snapshots, tests (`*.spec.*`, `*.test.*`, `*_test.go`, `console/e2e/`) and deleted files; above 1,200 lines the comment is a warning, above 3,000 lines or 100 files it says "too large". The check always passes (`ENFORCE: 'false'`). The `size/override` label only changes the comment heading; never apply it yourself, only a maintainer does.

## Module AGENTS.md — required per module

Every folder in `core-api/src/modules/<name>/` has an `AGENTS.md` that gives an agent the context for that module. **Read it before changing the module.** Keep it up to date in the same PR as the code:

- **New module**: add `core-api/src/modules/<name>/AGENTS.md`. A PR that adds a module without one is incomplete.
- **Changed module**: if the change touches anything the file describes (routes and permissions, entities and data model, events, queues and processors, gRPC, exported providers, imports from other modules, invariants, gotchas), edit those lines. If you move, rename or delete something, remove the old reference. A stale `AGENTS.md` is worse than none.
- **Cross-module change**: update the `AGENTS.md` of every module whose coupling changed, on both sides.
- **Removed module**: its `AGENTS.md` goes with it, and other modules' files stop referencing it.

Format (see `core-api/src/modules/comments/AGENTS.md` for a short example). Use these sections and drop any that don't apply:

1. `# <name> module` and a one- or two-line purpose.
2. `## Layout`: the important files and subfolders, one line each. Don't list every file.
3. `## Public surface`: HTTP routes with their permission/role, gRPC methods, MCP/agent tools, exported providers, events published and consumed, BullMQ queues/jobs.
4. `## Data model`: entities, key columns and constraints, cascade/soft-delete behaviour.
5. `## Invariants`: rules the code relies on that a reader would get wrong (tenant scoping, ordering, idempotency, security checks).
6. `## Coupling`: which modules it imports or is imported by, cycles and `forwardRef`, other code that writes its tables directly.
7. `## Gotchas` / `## Testing`: non-obvious pitfalls, and where the specs are or that there are none.

Same rules as this file: write facts that are true of the code today and that an agent would otherwise get wrong. Leave out generic NestJS advice. Name files and symbols exactly so they can be grepped. Aim for 30–120 lines. Don't copy code.

## Repository Layout

pnpm workspace (`pnpm-workspace.yaml`, `packageManager: pnpm@10.33.2`) with 2 Node packages + 1 Go service:

- `core-api/` — NestJS 12 on `@nestjs/platform-node` (TypeScript). REST API, TypeORM DB layer, better-auth, gRPC server (`:16276`), BullMQ, AI/LLM (AI SDK `ai` v7), MCP HTTP endpoint, storage (RustFS/S3), PDF reports, integrations (AWS, Cloudflare, Vercel), notifications (Telegram), i18n. Modules in `src/modules/*` (34 domains: `assets`, `projects`, `jobs-registry`, `workers`, `vulnerabilities`, `audit`, `workspaces`, `connectors`, `tools`, `workflows`, `storage`, `remote-execute`, `integrations`, `mcp` lives in `src/mcp`).
- `console/` — React 19 + Vite 8 + Tailwind v4. TanStack **Router** (file-based, `src/routes/` → generated `routeTree.gen.ts`) + TanStack Query, orval API client, shadcn/radix-ui/base-ui, recharts/echarts, xyflow, Playwright e2e in `console/e2e/`.
- `worker/` — Go 1.26 scanning worker (cobra + viper). Two entry points: `cmd/cli` (interactive TUI / headless) and `cmd/app` (env-driven, used by the Docker image). Talks to core-api over gRPC (`worker/internal/grpcclient/`, stubs in `worker/internal/gen/`), **spawns connector containers through the Docker Engine API** (`worker/internal/runtime/docker.go`), serves the connector callback gRPC on `:26276` (`worker/internal/connector/`). It hosts no browser process (no Chromium, no go-rod): the agent browser runs as Obscura session containers it starts and forwards MCP calls to (`worker/internal/worker/browser_mcp.go`, `docs/worker/browser.md`).

Shared infra (see `docker-compose.yml`): PostgreSQL `pgvector/pgvector:pg18` (`:5432`), Redis (`:6379`), RustFS S3 (`:9000`, admin UI `:9001`). IP geolocation needs no service: core-api memory-maps the DB-IP Lite databases in `core-api/.geoip` (gitignored; `GEOIP_DB_DIR` overrides it), downloaded by `task geoip:sync` and baked into the API image. Never write to these files in place while an API runs (SIGBUS kills it); the sync script swaps whole files.

## Key Commands (via `task`, from the repo root)

Root `taskfile.yml` `includes` three sub-taskfiles (`core-api/`, `console/`, `worker/`) and loads `dotenv` from all three `.env` files.

```bash
# Full project
task init              # pnpm install + go mod tidy + copy example.env + start postgres/redis/rustfs
task infra             # start postgres/redis/rustfs and wait for them
task dev               # infra, geoip:sync (when missing), then api:dev + console:dev (NODE_ENV=development)
task prod              # api:prod (NODE_ENV=production)
task build             # api + console + worker (worker cross-compiles cli + app)
task test              # api:test ONLY (console:test is commented out in the root taskfile)
task lint              # api:lint THEN console:lint — SEQUENTIAL, never parallelize
task clean             # node_modules + dist + worker/bin

# core-api
task api:dev
task api:build
task api:lint
task api:test          # jest --maxWorkers=50% --workerIdleMemoryLimit=512MB --silent (SWC)
task api:test:one SPEC=src/modules/storage/storage.service.spec.ts   # single file, same limits
task api:test:e2e      # boots full AppModule — needs postgres + redis up
task api:prod

# console
task console:dev       # vite dev server :5173
task console:lint
task console:test      # vitest WATCH mode (root `task test` skips console entirely)
task console:test:run  # single pass, CI equivalent (`vitest run`)

# worker
task worker:dev        # cmd/cli, node mode, connector auto-detect allowed locally
task worker:dev-app    # cmd/app, env-driven
task worker:dev replicas=3 network=<id> apiKey=<key>
task worker:lint       # go vet ./...
task worker:format     # go fmt ./...
task worker:check      # go build ./... (compile check)
task worker:test       # go test ./...
task worker:test-race  # go test -race ./... (use for concurrency changes)
task worker:build      # bin/oasm-cli + bin/oasm-app
task worker:install    # go mod tidy

# Codegen (MUST run after contract changes)
task gen-api           # orval: .open-api/open-api.json -> console/src/services/apis/gen/queries.ts (API must be booted; the spec itself is gitignored)
task proto             # protoc -> worker/internal/gen/** (Go stubs; installs the 2 protoc plugins)
task sync-connectors   # node scripts/sync-tool-manifest.mjs -> core-api/resources/connectors/manifest.json
task sync              # sync-connectors + api:models:snapshot + sync:catalogue (needs network)
task geoip:sync        # DB-IP Lite databases -> core-api/.geoip when missing (-- --force refreshes)
task check-connector-images  # every manifest image pullable anonymously (CI gate before release image builds)

# Database — see the hard rule below before using any of these
task migration:generate name=AddFooColumn
task migration:run
task migration:revert

# Docker
task docker-compose    # build+recreate full stack (workers=N scales oasm-worker, default 1)

# Release — see Releases below; only when the user explicitly asks
task release -- patch --dry-run          # preview: prints every change and command, writes nothing
task release -- v0.13.0                  # stamp package.json files, commit, tag, push main + tag
```

Missing entries: `console:test:coverage`, `console:e2e`, `api:test:watch` exist as package scripts but have **no** task entry — add one instead of calling the script.

`task api:test:cov` runs the unit suite with coverage under the same limits as `api:test`, and fails below `jest.coverageThreshold` in `core-api/package.json` (the measured baseline; raise it when coverage goes up, never lower it). `api:test` itself collects no coverage, so CI does not enforce the threshold yet.

`core-api/src/architecture.spec.ts` pins module coupling: the `@Global()` modules, `forwardRef` per file, entities registered outside their module, and cross-module imports. Adding or removing any of them fails the spec until its list is updated in the same change.

## Database Migrations — HARD RULE

**Agents must not create migration files on their own initiative.** A migration file only exists when the user explicitly asked for the schema change *and* approved generating it.

1. **Ask first, then wait.** If your task implies a schema change — new/renamed/dropped column, new table, new index, changed column type, new entity — that is *not* implied permission. Stop, state exactly what the schema change would be, and get an explicit "yes, generate the migration" before creating anything. Silence is not approval.
2. **Never hand-write a migration.** Do not create, stub, or `write` any file under `core-api/src/database/migrations/`. Do not run `psql`/`CREATE TABLE`/raw DDL, do not run `typeorm migration:generate` (or any `typeorm` CLI call) directly, do not hand-craft SQL migration files "because it's faster". The taskfile owns the correct DataSource (`-d src/database/database-config.ts`), the `ts-node` + `tsconfig-paths/register` wiring, and the dotenv load — bypassing it produces a broken or unrunnable migration.
3. **Use the taskfile command, with the lowercase var.** From the repo root:
   ```bash
   task migration:generate name=AddFooColumn
   ```
   `name=` is canonical (`MIGRATION_NAME=` is still accepted as an alias). If you pass neither, the task now **fails with an explicit error** — an empty output path is no longer possible. Verify the resolved path without side effects using `task --dry migration:generate name=X`.
4. **Review the generated diff before committing.** TypeORM diffs entities against the last applied migration, so output often contains junk: spurious drops, re-typed columns, index churn from renamed constraints. Fixing `up`/`down` **inside the file you just generated** is the only permitted hand-editing of a migration.
5. **Never modify or reorder an already-applied migration.** Files are `<epoch-ms>-<Name>.ts` and are recorded in the `migrations` table; editing applied history desyncs local, CI, and prod. Add a new migration instead. New files always append at the end of the sequence.
6. **Apply only to a local database.** Before `task migration:run` / `task migration:revert`, confirm `core-api/.env` points at the local Postgres and say which DB you are about to mutate. Never run these against a shared/staging/production database.
7. **Why this is non-negotiable:** `dataSourceOptions` in `core-api/src/database/database-config.ts` sets `synchronize: false` — the schema *only* ever changes through migrations. A missing or bogus migration is a real runtime bug, and `migrationsRun: NODE_ENV === 'development'` means a dev boot silently applies whatever is in the folder, so a hand-written file gets executed without anyone reviewing it.

Migration location: `core-api/src/database/migrations/` (88 files, newest last). Docker path: the `migration` compose service runs `typeorm migration:run -d dist/database/database-config.js` from the built image and gates `core-api` startup on it.

## Local Dev Setup

1. `task init` — enables pnpm via corepack, copies `core-api/example.env` → `.env` and `console/example.env` → `.env` (only when missing), runs `pnpm install` + `task worker:install` (`go mod tidy`), and starts `postgres` + `redis` + `rustfs` via compose.
2. `worker/.env` must be created by hand from `worker/.example.env` (`task init` does not copy it) — `WORKER_API_KEY` must match the key core-api expects.
3. `task dev` → API `:6276` (gRPC `:16276`, full Swagger/Scalar at `/api/docs` outside production; the API-key reference at `/api/platform/docs` in every environment), console `:5173`.
4. `task worker:dev` for a local worker. Worker **tools are not installed by any task**: the worker no longer downloads binaries. No tool is built in: every scan tool, including `subfinder` (with `dnsx`), `httpx`, `naabu` and `screenshot` (Obscura, image `connector-obscura`; manifest `preinstalled: true`: installed in every workspace, not uninstallable), runs as a connector container, so a worker needs the Docker socket and a CLI-mode worker (no Docker) runs no scan tool. The worker has no browser of its own: its Chromium and the `browser ...` command are gone (a `browser` line sent as a shell command is refused). The agent's `browser_*` tools run in a per-agent container of the same `connector-obscura` image (`OASM_OBSCURA_MODE=session`), which the worker starts only in node mode with Docker, the egress proxy and an internal `WORKER_CONNECTOR_NETWORK`; `WORKER_BROWSER_BACKEND` / `WORKER_BROWSER_IMAGE` no longer exist. `WORKER_TOOL_PATH` (default `oasm-tools`) is still created: it is the agent sandbox's bind mount. There is no `task worker:tools` — that task does not exist, and `worker/scripts/install.{sh,ps1}` are release-binary installers for end users, not tool installers.

## Configuration Files & Linting

### core-api
- `eslint.config.mjs` — type-checked rules that actually fail the build: `no-console: error`, `@typescript-eslint/no-floating-promises: error`, `@typescript-eslint/no-misused-promises: error`, `consistent-type-imports: error`, `no-explicit-any: warn` (relaxed in tests).
- `tsconfig.json` — `@/` → `src/`; Jest `moduleNameMapper` mirrors it. `strict` is on except `strictPropertyInitialization` (entities and DTOs declare fields without initializers). `task api:typecheck` checks `src` without specs; Jest (SWC) never type-checks. Packages without types are declared in `src/common/types/untyped-modules.d.ts`.
- `package.json` → `jest.transform` = `@swc/jest` (decorators + `decoratorMetadata`, target es5). **Do not** switch to `ts-jest` and **do not** drop `--maxWorkers` / `--workerIdleMemoryLimit` — both thrash RAM on this machine.
- Lint: `task api:lint` → `eslint "{src,apps,libs,test}/**/*.ts" --fix` (note: `--fix` mutates files).

### console
- `eslint.config.js` — react-hooks + react-refresh.
- `orval.config.ts` — reads the **patched** spec `.open-api/open-api.patched.json`, which it regenerates from `.open-api/open-api.json` on every run (patches the audit-export CSV response so the hook types as `Blob`). Any op with a `page` param is auto-switched to `useInfiniteQueryParam: 'page'`. Output: `src/services/apis/gen/queries.ts` (`clean: true`, axios + `orvalClient` mutator).
- `vite.config.ts` — `tanstackRouter()` generates `src/routeTree.gen.ts` from `src/routes/`. Never edit the generated tree; add/rename route files instead.
- Lint: `task console:lint` → `eslint .` (no `--fix`).

### worker
`task worker:format` (`go fmt`), `task worker:lint` (`go vet`), `task worker:check` (`go build ./...`). CI fails on any unformatted file.

## Environment Variables

| File | Key vars |
|---|---|
| `core-api/.env` (from `example.env`) | `POSTGRES_*`, `REDIS_URL`, `PORT=6276`, `GRPC_PORT=16276`, `GEOIP_DB_DIR` (optional), `OASM_CLOUD_APIKEY`, `ENCRYPTION_KEYS` (comma-separated KEKs, **last = active**), `RUSTFS_ENDPOINT/ACCESS_KEY/SECRET_KEY`, `CONNECTOR_IMAGE_REGISTRY` (mirror that replaces the `ghcr.io/oasm-platform` prefix of connector images; see Architecture Patterns → worker), `TRUSTED_ORIGINS` (browser origins besides `BASE_URL` that get CORS, from the API and the storage buckets, and pass better-auth's origin check; the only origin list, `CORS_ALLOWED_ORIGINS` is no longer read; required for a console opened over plain http off localhost, e.g. a LAN/VPN IP). Optional cloud-S3 knobs (`STORAGE_URL_BASE`, `S3_*`) default in `storage.config.ts` |
| `console/.env` (from `example.env`) | `VITE_API_URL` (dev `http://localhost:6276`) |
| `worker/.env` (from `.example.env`) | `WORKER_API_KEY`, `WORKER_MAX_CONCURRENCY`, `WORKER_GRPC_HOST/PORT`, `WORKER_TLS_ENABLED` (TLS to core-api; optional PEM files `WORKER_TLS_CA_FILE`, `WORKER_TLS_CERT_FILE` + `WORKER_TLS_KEY_FILE`, and `WORKER_TLS_SERVER_NAME`), plus `WORKER_MODE`, `WORKER_AGENT_SANDBOX` (`auto` (default), `true`, `false`: see Architecture Patterns → worker), `WORKER_TOOL_PATH`, `WORKER_TOKEN_FILE`, `WORKER_CONNECTOR_ADDR`, `WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT`, `WORKER_NETWORK`, `WORKER_DNS_RESOLVERS` (resolvers of the connector containers' DNS forwarder, `host:port` or bare IP → :53, passed as `OASM_DNS_RESOLVERS`; empty = 1.1.1.1:53, 8.8.8.8:53; an invalid value stops the worker), `WORKER_CONNECTOR_NETWORK`, `WORKER_EGRESS_PROXY/PORT/ALLOW`, `WORKER_UPSTREAM_PROXY_ALLOW` (non-public IPs/CIDRs a workspace upstream proxy may resolve to; empty = public only; must not cover the Docker host or other infrastructure: the self check only knows the worker container's own addresses) |

`validateEnv` (`core-api/src/common/config/env.schema.ts`, run by `ConfigModule`) refuses to boot on a malformed `PORT`/`GRPC_PORT`/`POSTGRES_PORT`, `POSTGRES_SSL`/`AUTH_RATE_LIMIT_DISABLED` other than `true`/`false`, a `REDIS_URL` or `BASE_URL` that is not a URL of the right scheme, or a `TRUSTED_PROXIES` entry that is not an IP/CIDR. It makes nothing required and leaves the values as strings; add a variable there when a bad value would otherwise be misread silently.

`ENCRYPTION_KEYS` semantics matter: the last key encrypts *and* decrypts, earlier keys are decrypt-only, and the built-in default stays decrypt-only too. New ciphertext is AES-256-GCM tagged with its key id (`v2:<keyId>:…`, workspace data `v2:dek:…`), so keys can move; the older AES-CBC formats stay readable, and `EncryptionUpgradeService` re-wraps DEKs and rewrites older ciphertext with the active key at boot. Outside development/test the API refuses to boot unless the last key is random and 32+ characters (`assertEncryptionKeys` in `main.ts`).

## Architecture Patterns

### core-api
- **Controller → Service → Repository/Entity**. Controllers do validation + mapping only.
- **Module wiring**: only cross-cutting infrastructure is `@Global()`: `DatabaseModule`, `ServicesModule`, `AuthModule`, `AuditModule`, `EventBridgeModule`, and `WorkspacesModule` (its service backs `WorkspacePermissionGuard`, which every workspace-scoped controller uses). Every other module imports the modules whose providers it injects, including the ones its guards need (`WorkerTokenGuard` needs `WorkersModule`). No `forwardRef`: break a cycle with a port, an in-process event, or by moving the provider to the module that owns its data. `core-api/src/architecture.spec.ts` pins the global list and the `forwardRef` count (0).
- **Table ownership**: write another module's table through that module's service. Registering its entity (`TypeOrmModule.forFeature`) is for reads and read models (reports, statistic, search); the few direct writes left are listed with their reason in `FOREIGN_ENTITIES` (`architecture.spec.ts`), and a new one needs the same kind of reason.
- **Errors**: services throw domain errors (`common/errors/domain.errors.ts`: `InvalidInputError`, `UnauthenticatedError`, `ForbiddenError`, `NotFoundError`, `ConflictError`), never Nest HTTP exceptions, because the same services run under gRPC, BullMQ and agent tools. `DomainExceptionFilter` (registered in `configureApp`) answers them on HTTP with the exact status and body of the matching Nest exception, plus 409 for an uncaught Postgres unique violation and 400 for `22P02`. Write messages in English; the same filter translates them (and Nest HTTP exception messages) into the request language through the `errors` i18n namespace, so a new thrown message needs an `errors` key in every language (`src/i18n/i18n.errors.spec.ts` fails otherwise). Controllers, guards and pipes keep Nest exceptions. To act on a caught error use `isNotFound` / `isInvalidInput` / `isConflict` / `isUnauthenticated` (`common/errors/error-checks.ts`), not `instanceof`. A response that needs a custom body (e.g. `ArtifactQuotaService`'s `{ code: STORAGE_QUOTA_EXCEEDED }`) stays a Nest exception.
- DTOs for every request/response (`class-validator` + `class-transformer`); Swagger decorators are required or orval generates unusable types.
- Entities in module folders (`BaseEntity` in `src/common/entities/`); `dataSourceOptions.entities` globs `**/*.entity{.ts,.js}`.
- **User data responses expose only `id`, `name`, `image`** — enforce in services, not controllers.
- `@WorkspaceAccess('<resource>.<action>', ...)` (`common/decorators/workspace-access.decorator.ts`) on every workspace-scoped handler, and `@WorkspaceId()` to read the id; workspace scoping is not optional.
- **Admin-only endpoints live in `src/modules/admin/`** and are served under `/admin/*` with class-level `@Admin()` (`modules/admin/admin.decorator.ts`: ADMIN role + `AdminGuard`, which enforces the admin IP allow-list) (system configs + logo upload, tool creation, public `POST /admin/init`). Put new platform-admin endpoints there, not in the domain module.
- gRPC server `:16276`, protos in `src/proto/`, Go stubs generated into `worker/internal/gen/` (there is **no** `grpc-client/` directory anymore — older docs are stale).
- BullMQ for async jobs; queue payloads are slim and tenant-scoped.
- MCP is an **in-process controller** (`src/mcp/mcp.controller.ts`, `GET /mcp` + `POST /mcp/message`, guarded by `McpGuard`) — not a separate server, no `ASSISTANT_HOST`/`SEARXNG_URL`.
- `main.ts` rewrites `../.open-api/open-api.json` from the live Swagger document on **every boot** (the full document `setupApiDocs` in `bootstrap/setup-api-docs.ts` returns; the filtered `/api/platform/*` one is not written) — that is why `task gen-api` needs a freshly booted API.

### worker
- Go module `worker/`, business logic in `internal/{cli,config,connector,execution,runtime,grpcclient,hostmetrics,observability,resource,security,telemetry,transport,tui,worker}`.
- `cmd/cli` flags: `--mode cli|node`, `--api-key`, `--max-concurrency`, `--grpc-host`, `--grpc-port`, `--tool-path`, `--network`. `cmd/app` is the same thing driven purely by `WORKER_*` env.
- **Connector model:** the worker node is a *node* that dispatches work to connector containers over the Docker Engine API and serves their callback gRPC on `:26276`. It therefore needs the host Docker socket (docker-outside-of-docker, root-equivalent — trusted images only) and the socket's group (`group_add: ['0']` on Docker Desktop). It auto-adds the `host-gateway` extra-host on Linux so `host.docker.internal` resolves; `WORKER_CONNECTOR_ADDR_ALLOW_AUTODETECT=1` is a **dev-only** escape hatch (compose sets `WORKER_CONNECTOR_NETWORK` instead: connectors join that network and dial the worker container's own IP on it).
- **Agent HTTP request log:** agent `execute_remote_command` shell commands run on the host get `HTTP_PROXY`/`HTTPS_PROXY` (and lowercase) = `http://oasm:<per-command token>@127.0.0.1:<egress port>` (token in the password slot), `NO_PROXY` = `localhost,127.0.0.1,::1,<grpc host>`, and `WGET2RC` = a 0600 temp file with the same credentials, because wget2 ignores proxy-URL userinfo (it replaces `~/.wget2rc` for that command). The token is revoked, connections still proxied under it (e.g. a backgrounded child's tunnel) are closed and the file removed when the command exits. The egress policy applies, so private/internal targets get 403 unless in `WORKER_EGRESS_ALLOW`. Only tools that honour the proxy env vars are captured; HTTPS shows only the CONNECT metadata unless the run is intercepted (below). Opt-in per workspace (`settings.agents.httpLogTlsIntercept`, sent as `intercept_tls` on the COMMAND event) and vetoed by `WORKER_EGRESS_TLS_INTERCEPT` (empty or `on` = allowed, any other value such as `off`/`false`/`0` = veto; with the veto, or with no system CA bundle, the CA is never created): an intercepted host command also gets `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`, `NODE_EXTRA_CA_CERTS` = a 0600 temp bundle (system roots, any readable files the host names in those same variables, and the worker's interception CA; removed on exit), `ca-certificate` in its `WGET2RC`, and `OASM_TLS_INTERCEPTED=1`. The CA is trusted only through those env vars, never installed system-wide. **Security:** the CA exists only in the worker's memory (new per process, never written to disk), so agent commands cannot read its key from a file; the worker makes itself non-dumpable at start, before it reads its configuration (`PR_SET_DUMPABLE` 0 on Linux, `internal/cli/protect.go`), so same-user commands cannot read its memory or environment through `/proc/<pid>` or ptrace. This does not depend on the veto; if it fails the worker warns and runs on, with interception off. It also means no core dumps, no same-user debugger attach and root-owned `/proc/<pid>/*`. Command lines stay readable: pass the API key as `WORKER_API_KEY`, not `--api-key`. It does not protect the key when the worker runs as root with `CAP_SYS_PTRACE` (e.g. a host binary run as root), since the commands then run as root too. The CA is valid for 10 years and replaced only when the clock leaves that window (a clock step); commands already running keep their old bundle, so their intercepted connections fail until they exit. Temp bundles and wget2 configs left by a killed worker are removed at the next start once older than 24 h. An intercepted HTTPS connection is logged per request (decrypted headers/body, same masking and caps; masking covers URL query and fragment in the path and in `Location`/`Content-Location`/`Referer`/`Refresh`, and a body that cannot be masked, i.e. compressed (`Content-Encoding`) or JSON that does not parse such as one cut at the cap, is not stored) instead of as a CONNECT row. The proxy verifies the upstream before presenting its own certificate, and splices the tunnel untouched (logged as a CONNECT, never a failed command) when the client does not open with TLS or the server speaks first, the client offers no TLS 1.2+ or no `http/1.1` ALPN (so HTTP/2-only and gRPC clients), the upstream handshake fails (bad certificate, version, client certificate requested), minting the leaf fails, or the `host:port` is in the worker's passthrough set. The egress deny list (the worker's connector address host and `WORKER_GRPC_HOST`; names compared without a trailing dot, and also resolved on every dial so their non-public IPs stay denied by IP literal, another name or SOCKS5, even inside `WORKER_EGRESS_ALLOW`; public IPs are not denied, since a CDN-fronted core-api shares them with scan targets; if a deny name fails to resolve, that dial ignores `WORKER_EGRESS_ALLOW`) also applies to the ClientHello SNI (tunnel denied; an unparsable ClientHello is denied too, since its SNI cannot be checked) and to each decrypted request's `Host` (403, nothing sent upstream). `Proxy-Authorization`/`Proxy-Authenticate` are stripped from decrypted requests. A client that does not trust the worker CA (pinning, a tool ignoring the env vars) fails its first HTTPS connection to a host: any failure before the first complete request on an intercepted connection (TLS alert, handshake error, close or reset) adds the normalized `host:port` to the worker-wide passthrough set for 1 h (at most 10,000 entries, expired ones dropped first), so later connections to it from any command on that worker are tunnelled. The set is not per session because core-api opens a session per command; proxied commands only run on a workspace worker, so it never spans workspaces. Known limitation: a TLS probe (handshake, then close without a request) counts as a refused certificate too and passes the host through. The worker batches events to core-api (`ReportEgressHttpLogs`) and a command that made proxied requests waits up to 2 s before EXIT so they flush. If core-api answers `Unimplemented` (older version), the worker drops the batch, logs one warning and pauses logging for 10 min; while paused nothing is queued, so the EXIT wait is skipped. `PermissionDenied`/`Unauthenticated`/`InvalidArgument` drop the batch without retries. A host `HTTP_PROXY`/`HTTPS_PROXY` is replaced for these commands. Agent host commands never use workspace upstream proxies (only connector executions carry a route); core-api refuses agent network tools for a workspace with an enabled proxy. Not proxied or logged: sandboxed agent commands (the default with Docker, see `WORKER_AGENT_SANDBOX`), CLI mode, `WORKER_EGRESS_PROXY=off`. If the egress listener dies, host commands lose proxied egress (fail closed).
- **Worker capacity** (`internal/worker/job_slots.go`, `PoolManager.Available`): no fixed slot count. Before each claim the worker asks for as many jobs as its free CPU/RAM budget (80% of the node) has room for, counting 500m and 512 MiB for each job it knows nothing about yet, claimed ones without a container included. A rest of at least half of that still takes one job (the smallest tools declare 250m). Jobs that wait for their own image (replica cap or backoff) do not count, but at most 16 claimed jobs wait (`maxWaitingJobs`). Jobs still without a container after 10 min in which their image freed no slot leave those places, their part of the estimate and of `WORKER_MAX_CONCURRENCY` to other tools (64 waiting in all), and the claim names their tools in `skip_tools`. `--max-concurrency` / `WORKER_MAX_CONCURRENCY` is an optional ceiling. Without the pool (cli mode, `WORKER_POOL_ENABLED=false`) the ceiling is sized once at startup.
- **Job lifecycle on the worker** (`internal/worker/`): a finished result is resent until core accepts it, and the job keeps its slot until then (`result_delivery.go`: no limit while core is unreachable, 10 min on errors, none on refusals). A scan cut off after it reported something is sent as a success with `partial_reason`. Before every claim, and every 10 s, the worker asks the Docker engine; while it does not answer the worker claims nothing and reports DEGRADED (`engine_watch.go`). A container removal the engine refuses is retried until it works (`internal/execution/removal.go`). On stop, work gets 3 s to finish, then every container is removed, all within Docker's 10 s; a job cut off by that is not reported, core gives it out again (`shutdown.go`).
- **Agent shell commands** (`internal/worker/remote_execute.go`, `commandRunner`): 16 at once, the next is refused with `server busy`. A command ends after 90 s (`timed out after 1m30s`), or when core stops waiting for it and sends CANCEL_TOOL for its session; on the host its whole process group is killed. Background processes of a command that ended in time are left alone. A headless worker never logs a command's text or output, only its session, duration, output size and result; the TUI shows both. A session (a directory under `WORKER_WORKSPACE_ROOT` on the host, a container in the sandbox) outlives the remote execute stream and is removed 30 s after its last command; only sandboxed sessions are capped (32 live). At shutdown the commands are killed and awaited before their sessions go. In the image `tini` is PID 1 and reaps what commands leave in the background; it is started through `env` with its binary unreadable so it stays non-dumpable (see the comments in `worker/Dockerfile` before changing the entrypoint).
- **Warm-pool isolation:** an idle connector container is reused only for a job of the same workspace (`Job.workspace_id` → `poolEntry.Tenant`); a job with config but no workspace (older core-api) never reuses one. A job without config never gets a container created with a profile in its `OASM_CONFIG` env, which the connector would fall back to. It also needs the identical upstream route (`poolEntry.route` = `routeFingerprint`, a sha256 over the proxies sorted by id with hashed credentials, `""` = direct): the egress proxy checks the route only at dial time, so the connector's keep-alive tunnels from the last job would otherwise carry the next job's traffic around a changed route. The config reaches the container as `OASM_CONFIG` env only when the manifest lacks `configInband`; it always travels in `ExecuteJob`. `security.SecretMasker` replaces the job's secrets with `***` in container logs, raw results and error messages before they reach Core.
- **Where agent commands run** (`setupAgentSandbox`, `internal/worker/agent_sandbox.go`): `WORKER_AGENT_SANDBOX` unset or `auto` = the sandbox in node mode when a Docker engine answers at start, else the host with a warning; `true` = the sandbox or an error; `false` = the host; anything else stops the worker. An engine that is there but fails never means the host. Host commands run as the worker's user and can read its files, which is why the sandbox is the default. The sandbox connects to the engine on its own (`runtime.NewSandboxEngine`), so it works without a connector address. Its image is pulled in the background at start and a command waits 30 s for it at most. A worker in the sandbox advertises `x-agent-sandbox`; the HTTP request log and TLS interception cover host commands only. At 32 live sandboxes an idle one makes room for a new one.
- The worker's HPKE key lives at `<WORKER_TOKEN_FILE>.key` (0600, created on first start) and its public half is sent on Join; core-api seals job secrets to it (`Job.sealed`: config, secret inputs, and the workspace's enabled upstream proxies with their credentials and, for HTTP/HTTPS proxies, the headers written on their `CONNECT` under `upstream.proxies`). Losing the key file while keeping the token makes sealed jobs fail until the worker rejoins with a new join key.
- Join identity is persisted at `WORKER_TOKEN_FILE` on the `worker-state` volume. Losing that file mints a new identity and startup orphan-reconcile can no longer recognise previously spawned containers.
- Connector catalogue comes from `core-api/resources/connectors/manifest.json`; refresh with `task sync-connectors` (set `MANIFEST_PATH=<local oasm-connectors checkout>/manifest.json` to preview an unmerged connector instead of pulling `main`).
- Connector images: core-api's `CONNECTOR_IMAGE_REGISTRY` (host[:port][/path], no scheme; refuses to boot when invalid) replaces the `ghcr.io/oasm-platform` prefix of every manifest image once, at load, keeping tags and digests; never edit the manifest to point at a mirror. Join returns the preinstalled connectors' images (`JoinResponse.preinstalled_images`) and a node-mode worker with Docker pulls them in the background after every join (`internal/worker/prepull.go`: two at a time, present images skipped, failures logged and retried at the next join, stopped on shutdown). An image pull runs inside `Manager.Submit` (container Create), before the connector connect timer starts, so it never counts against that timeout.

### console
- `components/{ui,common,<feature>}/` for shared/primitive/feature components, `pages/<page>/components/` for page-local logic.
- The admin area lives in `src/modules/admin/{pages,components,layout}` (the `/admin/*` pages, `/init-admin`, admin-only dialogs); `src/routes/admin*` files stay thin and import from there. Check the role with `isAdminUser()` from `@/modules/admin/utils`, not `role === 'admin'`.
- API hooks are orval-generated TanStack Query hooks (`use<OperationId>`) with the custom axios mutator at `src/services/apis/axios-client.ts`.
- Routes are file-based under `src/routes/` (`_authed.tsx` = authenticated layout, `__root.tsx` = root).
- `no-console` equivalent is enforced by lint; skeletons/empty states are expected on every data card (recent commits standardised this).

## Testing

- **core-api**: Jest, `*.spec.ts` colocated, `rootDir: src`, `testRegex: .*\.spec\.ts$`. Mock every external dep (DB, Redis, queues, cloud SDKs). Run `task api:test`; single file `task api:test:one SPEC=<path>`; e2e `task api:test:e2e` (needs live postgres + redis).
- **console**: Vitest (`task console:test` = watch, `task console:test:run` = single pass) + Playwright e2e in `console/e2e/` (has `global-setup.ts`, `fixtures/`, `helpers/`). Root `task test` does **not** run console tests — `pnpm --filter console run test:run` + `test:coverage` is what CI actually executes.
- **worker**: `task worker:test`, plus `test-race` for anything touching concurrency, pools, or the Docker runtime.
- Note: `refactor(core-api)` history dropped the connector tests — do not assume a test suite exists for a module; check before claiming coverage.

## Git Hooks & CI

- Husky v9. `pre-commit` — **fully commented out**, nothing is enforced locally. `commit-msg` — Conventional Commits required: `feat|fix|hot-fix|perf|chore|docs|style|refactor|test|ci|release(<scope>):`, merges allowed. `release` is reserved for the commit `task release` makes — don't use it by hand.
- CI (`.github/workflows/`, all path-filtered; the required checks `check-lint` / `check-test` filter inside the job so they always report on PRs): `check-lint` (core-api + console matrix), `check-test` (core-api only), `check-build`, `frontend-tests` (console, `main` only), `worker-ci` (go fmt check + vet + build cli/app), `check-connector-images` (PRs touching the connector manifest; also called by `build-release`, whose image builds need it), `build-release` / `build-nightly`. `pr-size` is the exception: it runs on every PR via `pull_request_target` and posts a sticky bot comment (warning above 1,200 lines, "too large" above 3,000 lines / 100 files) without failing the check. It must never check out PR code. Toolchain: Node **22** (`.nvmrc`), pnpm **10.33.2** (`packageManager` in root `package.json` — the only place to bump it), Go **1.26**. Dependabot PRs for patch/minor get auto-merged by `dependabot-auto-merge.yml` once required checks pass.
- Since pre-commit is inert, **you** must run `task lint` and `task test` before declaring a change done.
- Local CI rehearsal: `bash .github/scripts/test-local.sh <workflow>` (needs Docker + `act`).

## Releases

A release is one command, `task release`, run from the repo root on `main` (`taskfile.yml` → `scripts/release.mjs`). **Agents never run a real release on their own initiative** — it pushes to `main` and starts `build-release.yml`. A `--dry-run` is safe to run; the real thing needs the user's explicit go-ahead for that exact version.

```bash
task release -- patch --dry-run                # always preview first
task release -- patch --dry-run --skip-checks  # quick preview without lint + test
task release -- v0.13.0                        # explicit version (`v` is added if missing)
task release version=v0.13.0                   # same; VERSION= also works
task release -- minor                          # patch | minor | major, bumped from the newest semver tag
task release -- v0.13.0-rc.1                   # prerelease
```

The `--` is mandatory: go-task reads a bare `task release v0.13.0` as a task named `v0.13.0`. Other flags: `--skip-checks` (no `task lint` / `task test`, release is unverified), `--branch NAME`, `--all` (include bot/ci/style/release commits in the notes), `MESSAGE="…"` (custom tag message instead of the changelog). `--help` prints them all.

What a real run does, in order — it stops at the first failure:

1. **Pre-flight**: `git fetch --prune --prune-tags` (tags deleted on the remote are dropped locally), then refuses unless the working tree is completely clean (untracked files count), the current branch is `main`, HEAD equals `origin/main`, the tag exists neither locally nor on the remote, and the version is newer than the newest semver tag. Both package.json files are read and checked here too.
2. **Checks**: `task lint` then `task test`, then the tree must still be clean (`api:lint` runs `--fix`). Commit any lint fixes and run the release again.
3. **Stamp**: writes `version` (tag without `v`), `author: "oasm-platform"` and `license: "AGPL-3.0-only"` into `core-api/package.json` and `console/package.json`. The root `package.json` is the workspace manifest and is not touched. Values live in `PACKAGES` / `PACKAGE_FIELDS` at the top of `scripts/release.mjs`.
4. **Commit**: only those two files, on `main`, as `release(oasm): v0.13.0`. If the commit fails (e.g. the hook), both files are restored and nothing is tagged.
5. **Tag**: annotated tag on the release commit; its message is the changelog since the previous tag.
6. **Push**: `git push --atomic origin refs/heads/main refs/tags/v0.13.0` — both refs land or neither does. This is a direct push to protected `main`, so it only works for an account allowed to bypass the protection.

After the push, `build-release.yml` (on `push: tags: ['v*']`) builds the worker binaries and images and creates a **draft** GitHub release with the same notes (`node scripts/release.mjs --notes-only`). Publishing the draft is a manual step in the GitHub UI.

Gotchas:

- `git tag --list` sorts lexically (`v0.9.1` after `v0.12.0`). Use `task release -- patch --dry-run` or `git describe --tags --abbrev=0 origin/main` to see the real newest version.
- A dirty tree blocks the release, including uncommitted files from other work. Commit them or move them aside first. Don't stash on the user's behalf.
- If the push fails, the local release commit and tag stay. The script prints the exact push command to retry, plus the undo (`git tag -d vX && git reset --keep <previous HEAD>`).
- The package.json files must stay plain 2-space `JSON.stringify` form. If a file would be reformatted, the release refuses before writing anything.

## Docker

`task docker-compose` = `docker compose --env-file ./core-api/.env up -d --build --force-recreate`.

Services: `console` (`:3000`), `core-api` (`:6276` + `:16276`, healthcheck `/api/health`), `oasm-worker` (socket-mounted, connector callback `:26276` on the `oasm-connectors` network, not published), `postgres` (pg18+pgvector), `redis`, `rustfs` (`:9000`/`:9001`), and a one-shot `migration` service that gates `core-api` startup (`service_completed_successfully`).

The compose service key is `oasm-worker`, **not** `worker`. It scales (`task docker-compose workers=3`): connector containers join the `oasm-connectors` network and dial each replica on its own IP, so nothing is published on the host. `oasm-connectors` is `internal: true`: connectors reach the internet only through the worker egress proxy (`:26277`, `worker/internal/egress`), via `HTTP(S)_PROXY` = `http://oasm:<execution token>@…` and `ALL_PROXY` = `socks5h://oasm:<execution token>@…` (`buildContainerEnv`; token in the password slot, since with a user and no password git asks for the password and aborts the gitleaks/trivy clone, #944); connectors whose manifest says `egress: direct` (nmap, rustscan; core-api sends it as `Job.direct_egress` / `ToolRun.direct_egress`) are also attached to the default `bridge` and go direct. **Workspace upstream proxies** (`docs/worker/upstream-proxies.md`): the egress proxy dials a routed execution's targets through its workspace's enabled proxies (`worker/internal/egress/route.go`, route table from `execution.Manager.RouteFor`), never direct. A worker advertises it (`JoinRequest.upstream_proxy`, fixed per process, logged as `upstream proxies unsupported on this worker: <reason>`) only in node mode with the egress listener up, an internal `WORKER_CONNECTOR_NETWORK` (checked with `NetworkInspect`) and an encryption key; only `egress: direct` connectors (and any built-in tool, none today) cannot be routed (`subfinder`/`httpx`/`naabu`/`screenshot` are connectors, so they can). An existing non-internal `oasm-connectors` network must be removed (`docker network rm oasm-connectors`) before compose recreates it. Replicas share `worker-state` but each locks its own token slot (`.worker-token`, `.worker-token.1`, …) — two workers resuming the same token would share an identity and reap each other's connectors.

Volumes worth knowing: `pgdata` (mounted at `/var/lib/postgresql` — pg18 layout), `redis-data`, `rustfs-data`, `worker-tools-cache` (agent sandbox tool mount, and on `PATH` for agent host commands; it no longer receives tool binaries, so on upgraded installs the stale subfinder/httpx/naabu in it stay runnable by the agent until the volume is removed with `docker volume rm <project>_worker-tools-cache` with the stack down; operator steps in `docs/upgrading.md`), `worker-state` (worker join identity). `.open-api` is bind-mounted into `core-api` so the container regenerates the spec the console codegen consumes.

## Common Gotchas

0. **Never bypass the taskfile.** `npm run lint` / `pnpm run test` / `go test ./...` skip the RAM limits, worker caps, and transform config. Missing entry → add it to the taskfile.
1. **No unauthorized migrations.** See [Database Migrations](#database-migrations--hard-rule). Permission first, `task migration:generate name=<Name>` second, hand-writing never.
2. **`MIGRATION_NAME=` is a legacy alias** — `task migration:generate` wants `name=`; both work, neither is required-and-unchecked any more (missing name = hard error).
3. **API contract change → `task gen-api`**, then commit the regenerated `console/src/services/apis/gen/queries.ts`. The API must be running (the spec is rewritten on every boot).
4. **Proto change → `task proto`**; output is `worker/internal/gen/**`, and there is no `grpc-client/` dir.
5. **Console tests are not in `task test`.** Use `task console:test:run` (CI parity) — and note `task console:test` alone is watch mode and will hang.
6. **Generated code is read-only**: `console/src/services/apis/gen/`, `console/src/routeTree.gen.ts`, `worker/internal/gen/`, `.open-api/*`, `core-api/resources/connectors/manifest.json`.
7. **`.open-api/` is generated and gitignored.** core-api writes `open-api.json` on every boot and orval writes `open-api.patched.json` next to it; neither is committed, so boot the API before `task gen-api`. The better-auth spec merged into it is an input, not output: `core-api/resources/openapi/better-auth.json` (committed).
8. **Lint autofixes.** `task api:lint` runs with `--fix`; re-read files after linting instead of assuming your version survived.
9. **Only the last `ENCRYPTION_KEYS` entry encrypts.** Rotate by appending; drop an older key only after the boot log says no stored secret needs it. A new column holding secrets must be added to `SECRET_COLUMNS` in `encryption-upgrade.service.ts`, or rotation leaves it on the old key.
10. **`task lint` is sequential by design** (two type-aware ESLint processes exhaust RAM). Never run `api:lint` and `console:lint` in parallel/background.
11. **RustFS/S3 (`RUSTFS_*`) is not optional** — it backs storage and PDF reports. Compose only waits for `rustfs` to be *started*, not healthy, so a slow first boot can fail the first request that needs it.
12. **The worker needs the Docker socket**; without the right group id the daemon returns "permission denied" and API-version negotiation silently falls back to 1.24.
13. **CI is Node 22 (`.nvmrc`) / pnpm 10.33.2 / Go 1.26** — mismatched local versions produce failures that look like code bugs.
