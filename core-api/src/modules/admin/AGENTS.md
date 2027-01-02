# admin module

Platform-admin endpoints under `/admin/*`: the first-admin bootstrap, tool creation, system configs and settings (logo, sign-up, mail server), single sign-on providers, the CVE database, read/manage access to all users and workspaces (their credits included), and global (cloud) workers with their join keys.

## Layout

- `admin.module.ts`: imports the submodules. No exports.
- `admin.controller.ts` / `admin.service.ts`: `POST /admin/init`, `POST /admin/tools`.
- `admin.decorator.ts` / `admin.guard.ts`: `@Admin()` = `@Roles(Role.ADMIN)` + `@UseGuards(AdminGuard)`. `AdminGuard` holds admin-only checks beyond the role; today only the admin IP allow-list.
- `system-configs/`: `SystemConfigsModule` (exports `SystemConfigsService` and `MailService`), `SystemConfigsController`, `MailService`, `SignUpHook`, entity `SystemConfig`.
- `sso/`: `SsoProvidersModule` (exports `SsoProvidersService`), `SsoProvidersController`, `SsoProvidersHook`, entity `SsoProvider`. The runtime side (what better-auth signs in with) is `modules/auth/sso/sso-registry.ts`.
- `sso/schemas/`: one JSON Schema per provider type (`entra|google|okta|keycloak|oidc.schema.ts`, built by `defineSsoSchema` from the shared fields in `sso-fields.ts`), joined in `sso-provider.schema.ts` (`ssoProviderSchema` `oneOf` on `type`, `ssoSchemaFor`, `validateSsoConfig`). The console renders its form from it and the service validates against it. Type logos: `public/images/sso/<type>.svg`.
- `cve-intelligence/`: `AdminCveIntelligenceModule`: `AdminCveIntelligenceController` with `AdminCveIntelligenceService` (switch, sources, sync, imports) and `AdminTechnologyMappingsController` (calls `TechnologyMappingService`). The work is in `modules/cve-intelligence` and `modules/cve-matching`.
- `users/`: `AdminUsersModule`, `AdminUsersController`, `AdminUsersService` (`toAdminUserDto`), `PendingApprovalHook`.
- `workspaces/`: `AdminWorkspacesModule`, `AdminWorkspacesController`, `AdminWorkspacesService`, `AdminWorkspaceCreditsService` (the four credit routes, `dto/admin-workspace-credits.dto.ts`).
- `workers/`: `AdminWorkersModule`, `AdminWorkersController` (no service: it calls `WorkersService` and `WorkerJoinKeyService`), `dto/admin-workers.dto.ts` (`GetManyAdminWorkersDto`).

## Public surface

Every controller has class-level `@Admin()` (not bare `@Roles(Role.ADMIN)`; `admin.guard.spec.ts` asserts it for the seven it lists; `SsoProvidersController` has it too). The global `AuthGuard` runs first (session + role), then `AdminGuard` refuses with 403 when the client IP (`requestClientIp`, honours `TRUSTED_PROXIES`) is not in `settings.adminAccess.allowedIps`. An empty list allows every IP. `AdminGuard` also runs on the `@Public()` `POST /admin/init`. Workspace permissions do not apply here: admins bypass membership. Sensitive mutations carry `@RequirePasswordConfirmation()` (issue #1001), which runs after `AdminGuard`; browser sessions without a valid confirmation cookie get 403 `code: PASSWORD_CONFIRMATION_REQUIRED`, API-key and SSO-only requests skip, impersonated sessions get a plain 403. The protected Nest routes are `POST /admin/tools`, `PUT /admin/system-configs`, `PATCH /admin/system-configs/settings`, `POST/PATCH/DELETE /admin/sso-providers`, `PATCH /admin/cve-intelligence/{settings,providers/:provider}`, `POST /admin/cve-intelligence/providers`, `DELETE /admin/cve-intelligence/providers/:provider`, `POST /admin/cve-intelligence/imports[/presign]`, `POST/PATCH/DELETE /admin/technology-mappings`, `PATCH /admin/workspaces/{:id,:id/archived,:id/banned,:id/storage-quota}`, `POST /admin/workspaces/:id/credits/grants[/:grantId/revoke]`, the three admin worker join-key routes and `DELETE /admin/workers/:id`. `POST /admin/init`, logo presign/confirm/delete, SSO logo presign/confirm and the mail-server test are exempt.

| Route | Notes |
|---|---|
| `POST /admin/init` | `@Public()`. Refused (403) once any admin exists. 409 while another init holds the lock |
| `POST /admin/tools` | `ToolsService.createTool` |
| `GET/PUT /admin/system-configs` | name + logo. `GET` returns a signed logo URL, never the raw path |
| `GET/PATCH /admin/system-configs/settings` | `GET` uses `getSettingsView()` (mail password removed, `hasPassword` added) |
| `POST /admin/system-configs/settings/mail-server/test` | sends a test mail. SMTP errors come back as 400 |
| `POST logo/presign`, `POST logo/confirm`, `DELETE logo` | direct-to-storage upload into bucket `system`, prefix `logo` |
| `GET /admin/sso-providers/schemas` | the JSON Schema union of all provider types (`{ schema }`), what the console builds the provider form from |
| `GET/POST /admin/sso-providers`, `PATCH/DELETE :id` | single sign-on (OpenID Connect) providers. Body is `{ type, config }` (PATCH: `{ type?, config }`); `config` holds the schema's fields flat (`providerId`, `name`, `clientId`, `clientSecret`, `tenantId`/`issuerUrl`, flags, role fields, optional `logoPath`). `clientSecret` is write-only (`hasClientSecret` in responses); an empty one in a PATCH keeps the stored one. PATCH merges `config` over the stored provider and validates the result; `null` clears only `logoPath`, `adminRoleValues` and `allowedRoleValues` (`''` also clears `logoPath`), anywhere else it is refused, since a cleared field would fall back to a column default (`enabled: null` would switch the provider on); unknown keys are refused. `providerId` cannot change (it is in the callback URL and on `accounts.providerId`). Every write reloads the providers into better-auth on this instance |
| `POST /admin/sso-providers/logo/presign`, `POST logo/confirm` | direct-to-storage logo upload into bucket `system`, key `sso-logo-<uuid>.<ext>`, png/jpg/gif/webp only (no svg: the bucket is public and an svg opened on the console origin runs script), 5 MB. The upload is signed with the content type of the extension, a different `contentType` is refused. `confirm` returns the `logoPath` (`system/<key>`) for the config; nothing is attached until the provider is saved, and saving a new `logoPath` re-checks the stored object (type, size) and refuses a path another provider uses. A replaced or deleted provider's logo is deleted best-effort, never while another row still points at it |
| `GET /admin/cve-intelligence`, `PATCH settings`, `PATCH providers/:provider` | state of the CVE database, its switch, and each source's switch, priority and credential (write-only: `hasCredential`). No workspace; mutations are audited by `AdminAuditInterceptor` |
| `POST /admin/cve-intelligence/providers`, `DELETE providers/:provider` | add a custom CVE source (asked for `testCveId` first, saved only when that answers) or delete one with what it stored. Built-in sources cannot be deleted |
| `POST /admin/cve-intelligence/sync`, `GET runs` | queue a sync (202), the last 30 runs |
| `POST /admin/cve-intelligence/imports/presign`, `POST imports` | direct-to-storage upload into bucket `cve-imports`, then a queued import (202). Works while the database is off |
| `GET/POST /admin/technology-mappings`, `PATCH/DELETE :id` | technology to CPE product, for all workspaces. Builtin rows can only be turned off. Every write queues a sweep |
| `GET /admin/users[/:id]` | replaces better-auth's disabled `/admin/list-users` and `/admin/get-user`. The list excludes `Role.BOT` and accepts a `workspaceId` filter |
| `GET /admin/workspaces[/:id]`, `PATCH :id`, `PATCH :id/archived` | all workspaces, including archived. The list takes `isArchived` and `isBanned` filters |
| `PATCH /admin/workspaces/:id/banned` | `{ isBanned, banReason?, banExpiresIn? }`: same fields and units (seconds, at most ten years) as better-auth's ban-user, but a ban needs a reason (`InvalidInputError`). Re-banning a banned workspace is a no-op; unban clears the three columns. See the `workspaces` module for what a ban stops |
| `PATCH /admin/workspaces/:id/storage-quota` | `ArtifactQuotaService.setQuota`. `null` resets to the default |
| `GET /admin/workspaces/:id/credits` | `{ balance, grants }`; `category` and `includeClosed` filter the grants (open ones by default), and this is where an admin finds a grant id |
| `GET /admin/workspaces/:id/credits/transactions` | `{ data, nextCursor }`, same filters as the workspace route (`type`, `status`, `from`, `to`, `cursor`, `limit` 1-100, default 50), plus `createdBy` and `metadata`, which members never get |
| `POST /admin/workspaces/:id/credits/grants` | 201 `{ workspaceId, balance, grant }`. Only `bonus` grants. Body `{ amount, reason, idempotencyKey, startsAt?, expiresAt \| expiresInDays }` (exactly one expiry, else 400). The key is stored as `admin:<key>` so it never meets a system key such as `plan:<date>`. `requestGrant` in a transaction, then `applyNow`; a rejected grant is 409 |
| `POST /admin/workspaces/:id/credits/grants/:grantId/revoke` | 200 `{ workspaceId, balance, grant, creditsRevoked }`, optional `{ reason }`. `creditsRevoked` is what the revocation itself took: 0 when nothing was left or it was revoked already |
| `GET /admin/workers` | global (cloud) workers only, online or not: `WorkersService.getWorkerList` with `scope = cloud` and no workspace. Same filters as `GET /workers` minus `scope` |
| `GET /admin/workers/:id` | `getWorkerById(id, undefined, true)`: a workspace worker is 404 |
| `DELETE /admin/workers/:id` | `WorkersService.removeGlobalWorker` (releases jobs, deletes the row = revokes the token), then `RemoteExecuteSubscribeService.disconnectWorker`. A workspace worker is 404 |
| `POST /admin/workers/join-keys`, `POST join-keys/:id/rotate`, `DELETE join-keys/:id` | one-time global join keys (`WorkerJoinKeyService.createGlobal` / `rotateGlobal` / `revokeGlobal`, TTL 300 s). Any admin may rotate or revoke any global key; a workspace key id is a silent no-op |

The four credit routes are 404 while `WorkspaceCreditsPort.isEnabled()` is false (`WorkspaceCreditsEnabledGuard`, which runs before validation and the password prompt) and 404 for an unknown workspace.

Events: `workspace.updated` (admin update, archive and ban: `changes.isBanned` and `changes.banReason`; credit grant and revoke: `changes.creditsGranted`/`creditsExpireAt` or `creditsRevoked`, `creditsReason`, `creditsAvailable`, `metadata.creditGrantId`), `storage.quota.updated`.
User ban, unban, create-user, update-user, set-role, set-user-password, session revocation and impersonation are better-auth admin-plugin routes under `/api/auth/admin/*`, not controllers here; `PasswordConfirmationHook` (auth module) requires the same confirmation cookie on those nine routes. A workspace ban is the Nest route above.

## better-auth hooks (`@Hook()` providers, wired by `AuthModule`)

- `SignUpHook` `@BeforeHook('/sign-up/email')`: throws `FORBIDDEN` unless `isSignUpAllowed()`, which needs **both** `settings.auth.allowSignUp` and `settings.mailServer.enabled`. It skips calls without `ctx.request`, so the server-side bootstrap passes.
- `PendingApprovalHook` `@BeforeHook('/admin/unban-user')`: refuses to approve a pending sign-up whose email is unverified while the mail server is on. `@AfterHook('/sign-in/email')` replaces `BANNED_USER` with `EMAIL_NOT_VERIFIED` for those accounts. It runs after the password check, so it reveals nothing to someone guessing.
- `SsoProvidersHook` `@BeforeHook('/sign-in/oauth2')` and `@BeforeHook('/oauth2/callback/:providerId')`: reloads the enabled providers from `sso_providers` (`SsoProvidersService.reload`) when the table's row count or latest `updatedAt` changed (one aggregate query otherwise), so a replica that did not serve the admin's change signs in with the current list.
- `PasswordConfirmationHook` (in the auth module, not here) guards better-auth's admin-plugin mutations; it runs before the endpoint's own checks and skips unauthenticated and non-admin calls so those keep their existing answers.
- "Pending approval" means `banned = true` and `banReason = PENDING_APPROVAL_REASON` (set in `auth.ts` `databaseHooks`). Approving is unbanning.

## Data model

- `system_configs`: a single row (the oldest, should there be more). `findOrCreateConfig()` creates it lazily; `readStoredSettings()` reads the stored sections without creating it. Columns: `name`, `logoPath` (`<bucket>/<key>`), `settings` jsonb keyed by section.
- `SystemConfigsService.DEFAULT_SETTINGS` fills in missing sections on read. Defaults: `auth.allowSignUp = false`, `adminAccess.allowedIps = []`, mail server off, `cveIntelligence.enabled = false`.
- `settings.adminAccess.allowedIps`: IPs or CIDR ranges (validated by `isIpOrCidr`, max 100). `updateSettings` trims and de-duplicates them, and refuses (400) a non-empty list that does not cover the saving admin's own IP, so they can't lock themselves out. Recovery if locked out anyway: clear the list in the `system_configs.settings` row.
- `updateSettings` merges per section with one SQL `jsonb` statement, so concurrent saves of different fields don't overwrite each other. Don't replace it with load-modify-save.
- `settings.controlPlane` is internal: it is in no DTO and not in `DEFAULT_SETTINGS`, so `PATCH /admin/system-configs/settings` cannot write it and a CE install has no trace of it (`GET` returns it once it exists). Its owner (`ee/control-plane`) writes it with `SystemConfigsService.mergeSettingsSection(section, fields)`, which merges through the same SQL statement and validates nothing: never pass request input to it. It never holds the control plane secret.
- `settings.mailServer.password` is encrypted with the global `encrypt()` (system KEK, not a workspace DEK). An empty password in a PATCH keeps the stored one. It is listed in `SECRET_COLUMNS` (`encryption-upgrade.service.ts`), so a new secret in `settings` must be added there too.

- `sso_providers` validation: the type's schema (`validateSsoConfig`, Ajv) owns the field rules (tenant vs issuer URL, no multi-tenant Entra ids (names and the consumers GUID), https issuer with a host and no query/fragment, generic types may not use Microsoft's multi-tenant issuers and only the Google type may use accounts.google.com, Google sign-up needs `allowedRoleValues`, role sync needs `adminRoleValues`, `logoPath` only in the `system` bucket under `sso-logo-`). The service adds what a schema cannot see: reserved and taken ids, linked accounts (`assertSameIdentitySource`), trimming and de-duplicating. A schema's `default` is only the form's starting value: a request that omits a field gets the safe column default (sign-up off, no role sync). Changing a rule means changing the schema, not the service or the console.
- `sso_providers.metadata` jsonb (default `{}`): `logoPath` (`SSO_METADATA_KEYS`), display only. The API shows it as flat fields (`logoPath`, `logoUrl`); `GET /metadata` carries `logoUrl` per provider. There is no per-provider button color: the console draws every sign-in button as the default outline button in the app theme.
- `sso_providers`: one row per provider. `providerId` unique (better-auth's `credential`/`email` are refused; delete keeps the provider's `accounts` rows, so create also refuses an id that still has any, `ssoProviderIdHasLinkedAccounts`), `type` enum `sso_provider_type` (`entra` uses `tenantId`, every other type `issuerUrl`, an https URL whose `/.well-known/openid-configuration` is read), `clientSecret` encrypted with the global `encrypt()` and listed in `SECRET_COLUMNS`, `scopes` always include `openid`. Flags: `enabled`, `pkce`, `allowSignUp` (new people get an active account, not a pending one; off unless the request sets it, column default false too; Google needs `allowedRoleValues`, the Workspace domain with `roleClaim` `hd`), `allowAccountLinking` (default off), `roleSync` + `roleClaim` (dotted path) + `adminRoleValues`, and `allowedRoleValues` (when not empty, sign-in needs one of them or an admin value in `roleClaim`, with or without role sync). Entra's `common`/`organizations`/`consumers` tenants are refused: they let any Microsoft account in. The client secret is trimmed; an issuer URL with a query or fragment is refused. Disabling or deleting an enabled provider deletes the sessions of every user with an account at it, before the change is saved (a failure leaves the provider on) and once more after it, logged only (`revokeSessions`, through better-auth's `deleteUserSessions`, so Redis too); the admin making the change keeps their own sessions.

## Invariants

- First admin: `bootstrapAdmin` runs under `@Lock('admin-init')` (Redis, shared across instances). It signs up through `AuthService.api.signUpEmail`, then sets `role = admin` and `emailVerified = true`. If that update fails, it deletes the half-created user. `createFirstAdmin` then calls `signInEmail` but throws the result away, so the response sets **no** session cookie.
- `logo/confirm` rejects keys that contain `/`, `\` or `..`. The stored `ContentType` must equal the MIME type of the key's extension (allow-list in `allowedImageExtensions`), and the size must be 5 MB or less. The previous logo object is deleted best-effort.
- The list endpoints map `sortBy` through a `SORT_COLUMNS` allow-list. Keep that when adding sort fields.
- **Admin mutations are audited** by `admin-audit.interceptor.ts` (`APP_INTERCEPTOR` of `AdminModule`, writes through `AuditService`), keyed on the marker `@Admin()` sets (`ADMIN_ROUTE_KEY`): platform rows with no workspace, no request body; a failed `@PublishEvent` handler is recorded here too. Global join keys and worker removal are also logged with `Logger`. Never log a join key's value.
- `AdminUserDto` exposes email and ban fields. This is the one place where user data goes beyond `id/name/image`, and it is admin-only.

## Coupling

- `AdminGuard` injects `SystemConfigsService`, so every module with an `@Admin()` controller imports `SystemConfigsModule` (including `AdminWorkspacesModule`). Controller specs that compile a `TestingModule` must provide it.
- The IP allow-list does not cover better-auth's `/api/auth/admin/*` routes (ban, set-role, impersonate, create-user): they are served by the better-auth handler, not Nest controllers. Password confirmation does cover those routes through `PasswordConfirmationHook`.
- `SystemConfigsModule` is imported by `CveIntelligenceModule`, `AdminCveIntelligenceModule`, `AdminUsersModule`, `AdminWorkspacesModule`, `AdminWorkersModule`, `SsoProvidersModule`, `ControlPlaneModule` (`ee/`) and `RootModule` (`GET /metadata` uses `getConfig` and `isSignUpAllowed`). It is not global.
- `AdminWorkersModule` imports `WorkersModule` (`WorkersService`, `WorkerJoinKeyService`, `RemoteExecuteSubscribeService`). Nothing under `workers` imports admin.
- `AdminModule` imports `ToolsModule` (`POST /admin/tools`), and `SystemConfigsModule` imports `StorageModule` (logo upload). Module order in `combine.module.ts` does not matter (the old tools ↔ workers ↔ jobs-registry cycle is gone).
- `AdminWorkspaceCreditsService` reaches credits only through `WORKSPACE_CREDITS_PORT` (global, from `modules/workspace-credits`) and reuses its DTOs and mappers; it reads `workspaces` to answer 404 and owns the transaction of `requestGrant`.
- `AdminWorkspacesService` writes the `workspaces` table directly and does not go through `WorkspacesService`. `AdminUsersService` reads `workspace_members` with raw SQL and presence through `UserPresenceService`.
- `MailService` only owns SMTP delivery (`send`) and the test email (`sendTest`); `AuthMailer` in `modules/mail` owns better-auth verification/reset wiring. Sender failures are logged, never thrown (sign-up and reset requests still answer normally).

- `RootModule` imports `SsoProvidersModule`: `GET /metadata` lists the enabled providers (`listPublic`) for the sign-in buttons.
- `SsoProvidersService` writes into `modules/auth/sso/sso-registry.ts` (`applySsoProviders`); `auth.ts` reads it. Nothing in auth imports admin.
- `SsoProvidersModule` imports `StorageModule` (logo upload, signed logo URLs) as well as `SystemConfigsModule`. Adding a provider type needs a `SsoProviderType` value (a database enum: a migration), a schema file listed in `sso-provider.schema.ts`, and `public/images/sso/<type>.svg`; `sso-provider.schema.spec.ts` fails while a type has no schema.

## Gotchas

- `GET /admin/users/:id` does not exclude the bot user. The list does.

## Testing

Specs exist for every service, controller and hook here except `admin-users.controller.ts` and the two controllers of `cve-intelligence/` (the work behind them is covered by `test/cve-*.e2e-spec.ts`).
