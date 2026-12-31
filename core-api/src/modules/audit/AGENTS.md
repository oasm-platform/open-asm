# audit module

Workspace audit trail: the append-only `audit_events` table, its read/export API, the action catalog, and the 2-year retention job.

## Layout

- `audit.service.ts`: `AuditService` (in-transaction writes, best-effort writes, actor context, GDPR pseudonymization, keyset list and export) plus `encodeCursor` / `decodeCursor`.
- `audit-events.controller.ts`: routes under `workspaces/:id/audit`, `toAuditCsv`.
- `constants/audit-events.ts`: `AUDIT_ACTION_CATALOG` (single source of truth) and the derived `AUDIT_EVENTS`, `AuditAction`, `AUDIT_EVENT_LABELS`, `AUDIT_WIRING`, `AUDIT_EVENTS_RE`.
- `audit-retention.service.ts` + `processors/audit-retention.processor.ts`: deletes rows older than 2 years.
- `entities/audit-event.entity.ts`, `dto/audit.dto.ts`.

## Public surface

| Route | Permission |
|---|---|
| `GET workspaces/:id/audit` | `audit.read` (`workspaceParam: 'id'`) |
| `GET workspaces/:id/audit/actions` | `audit.read`; returns the catalog, no DB access |
| `GET workspaces/:id/audit/export` | `audit.read`; CSV, max 10,000 rows (400 above) |

- `@Global()` module registered in `app.module.ts` (not `combine.module.ts`). Exports `AuditService` only.
- BullMQ queue `BullMQName.AUDIT_RETENTION`: repeatable job `audit-retention`, pattern `0 1 * * *`, `attempts: 3`, registered in `AuditRetentionService.onModuleInit`.
- The export writes its own `audit.exported` row via `auditSafely` before the CSV is sent; a capped (rejected) export writes nothing.

## Write paths

1. **Event bus (most actions).** Controllers carry `@PublishEvent(EVENT_CATALOG.x)`; `event-bridge/sinks/audit/audit.sink.ts` (`AuditSink`) materializes events with `EVENT_POLICY[name].persist === true` into `audit_events`, idempotent on `eventId` (`ON CONFLICT DO NOTHING`), as a single exclusive consumer under a Redis lock. This module does not own that code.
2. **`AuditService.recordInTx(manager, input)`** for actions that must commit atomically with the change or need a before-state: `workspace.deleted`, `member.removed`, `member.permissions.updated`, the three `permission_group.*` actions (all in `WorkspacesService`), plus `audit.exported`. These handlers must **not** also carry `@PublishEvent`, or the action gets two rows with different `eventId`s. `auditSafely` wraps it in its own transaction and never throws (`targets.service.ts` uses it too).
- **Known-host import** is audited as `target.assets_imported` via `@PublishEvent` on `TargetsController.importKnownAssets`: `resourceId` is the target id and `metadata` carries the `created`, `existing`, `coveredByTarget` and `rejected` summary counts. The action is in `AUDIT_ACTION_CATALOG`, the event catalog (`persist: true` in `EVENT_POLICY`) and appears in audit lists/exports like other target actions.

3. **`AdminAuditInterceptor`** (`modules/admin/admin-audit.interceptor.ts`, an `APP_INTERCEPTOR` of `AdminModule`): every `POST/PUT/PATCH/DELETE` on an `@Admin()` route (marker `ADMIN_ROUTE_KEY`) writes a row with NULL `workspaceId`, action `admin.<controller segment>.<handler>` (outside the catalog), outcome success or failure, metadata `method`, `route` and route params, never the body. A `@PublishEvent` handler is skipped on success and recorded on failure (the bus has no workspace then). `route` is `METHOD /path`, built from Nest metadata (platform-node has no `req.route`). `recordInTx` cuts `actorName` / `actorEmail` to 255. Guard rejections are not recorded, nor are failures with no actor (the public `POST /admin/init`). No API reads these rows: every list and export filters by workspace.

## Data model

- `audit_events` (`AuditEvent`, does not extend `BaseEntity`, no `updatedAt`): `eventId` uuid UNIQUE NOT NULL (the CloudEvents id; direct writes mint a random one), nullable `workspaceId`, `occurredAt` timestamptz, actor fields, `action` (≤64), `resourceType` (≤32), `outcome`, `sourceIp` inet, `changes` and `metadata` jsonb.
- Indexes all lead with `workspaceId` (`IDX_ae_workspace_time/_action/_resource/_actor`). No FKs: rows survive deletion of the workspace or user.

## Invariants

- **Append-only is enforced in Postgres**, not in code: trigger `audit_events_no_modify` (statement-level, BEFORE UPDATE/DELETE/TRUNCATE) runs `block_audit_mutation()` from migration `1786800000000-CreateAuditEvents.ts`. It raises unless:
  - UPDATE with `app.audit_pii_sweep = 'on'` (only `pseudonymizeActor` and the `AddEventIdToAuditEvents` backfill), or
  - DELETE with `app.audit_retention = 'on'` (only `AuditRetentionService`),
  - and in both cases the DB user is superuser or a member of role `audit_maintenance`. TRUNCATE is always blocked.
  The GUCs are set with `set_config(..., true)` (transaction-local) inside an explicit transaction. The migration cannot create `audit_maintenance`; ops must provision and grant it, or retention and GDPR sweeps fail for a non-superuser app user.
- Never write `audit_events` with `.save()` on an existing row, `.update()` or `.delete()` anywhere else; it will throw at runtime.
- `changes` and `metadata` go through `redactSecrets` (shared with the event bus in `event-bridge/publishing/redact-secrets.ts`). Metadata values are scalars or string lists only.
- Tenant isolation: `buildEventQuery` always filters on the route `workspaceId`. Lists are `occurredAt DESC, id DESC` with a keyset cursor (base64url of `iso|uuid`, strictly validated, 400 on anything malformed). `limit` is 1–100, default 20.
- CSV export neutralizes formula injection (fields starting with `= + - @ \t \r` get a `'` prefix).
- `buildActorContext(req)`: a request with `req.apiKey` (set by `AuthGuard`) → `AuditActorType.ApiKey`, `actorId` = the key owner's user id, `actorName` = `"<user name> (API key <key name>)"`, and `metadata` `keyId` / `keyPublicId` (both built by `common/utils/api-key-actor.util.ts`, `apiKeyActorName` / `apiKeyActorMetadata`, shared with the event interceptor so the row and the envelope cannot differ) (not `apiKey*`: `redactSecrets` drops those key names). Otherwise a session user → `User`, and no identity → `System`. It never reads the raw `x-oasm-api-key` / `Authorization` headers, so no token can reach the table; specs assert that. User agent is capped at 512 chars.
- API key audit actions: `api_key.created` (metadata `keyId`, `keyPublicId`, `scopes`, `neverExpires`), `api_key.updated` (metadata `keyId`, `keyPublicId`, `nameChanged`, `addedScopes`, `removedScopes`), `api_key.disabled`, `api_key.enabled` and `api_key.deleted` (metadata `keyId`, `keyPublicId`, `name`; every api_key event names the key `keyId` / `keyPublicId`, never `publicId`) are published by `ApiKeysController` (`create`, `update`, and the bulk `disable`, `enable`, `remove` taking `{ ids }`) through `@PublishEvent`, never with the secret, hash or `lastChars`; a bulk call publishes ONE event (so one audit row) per key it actually changed, through `fanOut`; a key already in the requested state, and a call that changed nothing, publish nothing; there is no `api_key.revoked` any more; `api_key.auth_failed` (outcome `denied`) is written by the API key authenticator for a failed authentication of a known key, throttled per key. `workspace.api_key.rotated` no longer exists.
- Retention: rows older than 2 years are deleted for every workspace and for platform rows, daily, in batches of 5000 in one transaction. Nothing is archived.

## Adding an audit action

Add one entry to `AUDIT_ACTION_CATALOG` (action, label, controller, method), a matching leaf in `event-bridge/contracts/event-catalog.ts` and `persist: true` in `event-bridge/routing/event-policy.ts`, then decorate the handler. `event-policy.spec.ts` and `event-catalog.spec.ts` fail if the persisted set and the catalog drift. The query DTO validates `action` with `@IsIn(AUDIT_EVENTS)`.

## Coupling

- Callers of `AuditService`: `workspaces.controller.ts` / `workspaces.service.ts` (`recordInTx`, `pseudonymizeActor` after member removal), `targets.controller.ts` / `targets.service.ts`.
- `pseudonymizeActor(actorId)` updates rows by `actorId` across **every workspace** (not only the one the member was removed from), but never admin rows (NULL `workspaceId`, or `metadata.platformAdmin`). It runs after the removal commits and its failure is only logged.
- `event-bridge` registers the `AuditEvent` repository and writes the table through `AuditSink`. `projects/project-results.service.ts` reads `audit_events` with raw SQL for project activity.

## Testing

`audit.service.spec.ts`, `audit-events.controller.spec.ts`, `audit-retention.processor.spec.ts`, `audit-wiring-m4-3.spec.ts` (decorator wiring on other modules' controllers), and `audit.module.boot.spec.ts`, which compiles the real DI graph so a missing provider fails the suite instead of prod boot. The trigger itself is not covered by unit tests.
