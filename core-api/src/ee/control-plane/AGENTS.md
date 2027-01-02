# ee/control-plane

Commercial. Control plane mode and the core's copy of each workspace's plan. The control plane server owns plans, subscriptions and payments; core only calls it, never the other way round, and never while a user creates jobs.

## Layout

- `control-plane.config.ts`: reads the two `.env` variables. `control-plane-mode.ts`: `CONTROL_PLANE_MODE`, decided once at boot.
- `control-plane.client.ts`: every HTTP call (contract v1), zod-validated.
- `workspace-plan.entity.ts`: `ee_workspace_plans`. `plan-rules.ts`: effective entitlements, the upcoming allowance, the anchor and revocation rules (pure).
- `workspace-plan.service.ts`: provisioning, apply, revocation, scheduled changes, deletions, refresh, view. `workspace-plan.sync.ts`: event listeners and the two crons.
- `workspace-plan.binding.ts`: gives `WORKSPACE_PLAN_PORT` the service in mode on, the CE default otherwise.

## Turning the mode on and off

- On: set both `CONTROL_PLANE_API_URL` (with the `/api` prefix; https except localhost) and `CONTROL_PLANE_SECRET` (32+ characters) and restart **every** replica. It is recorded in `system_configs.settings.controlPlane` (`enabled`, `apiUrl`, `activatedAt`); the secret is never stored. Boot reads it without creating the config row, so a CE boot writes nothing.
- Removing the variables does not turn it off: the mode stays on, logs an error at boot, calls nothing and still meters.
- Off: delete that section (`UPDATE system_configs SET settings = settings - 'controlPlane'`) **and** restart with both variables empty. Plan and credit rows stay in the database. A dev or test database that once had the mode on keeps it until then.
- Off means: listeners and crons return at once, no HTTP, no `ee_*` row, `POST /workspace-plan/refresh` is 404.

The same section also holds what the cron stores: `cursor` (plan changes) and `defaultPlan`.

## Changing the control plane

The cursor and the row versions belong to one server's data. Another server, or one restored from a backup, may number lower, and core then ignores it without a word. Boot logs an error when `CONTROL_PLANE_API_URL` differs from the recorded one, once; a restore behind the same URL is not detected. Unless it is the same server at a new address, run:

```sql
UPDATE system_configs SET settings = settings #- '{controlPlane,cursor}';
UPDATE ee_workspace_plans
   SET "version" = 0, "snapshot" = "snapshot" - 'deferredVersion', "status" = 'pending'
 WHERE "status" <> 'deleted';
```

The next 5 minute runs register the rows again, 200 a run, each owner's oldest first. Stored anchors stay: an earlier one from the server is refused and logged.

## Contract v1 (core's side)

`Authorization: Bearer <secret>`, JSON, 5 s timeout, 64 KB cap, no redirects.

| Call | Used by |
|---|---|
| `PUT /v1/workspaces/:id` `{ ownerUserId, periodAnchor }` | registration, `pending` retries, owner changes |
| `GET /v1/workspaces/:id/plan?refresh=` | plan changes, hourly cron, refresh route (404: register) |
| `GET /v1/plan-changes?cursor=&limit=` | 5 minute cron |
| `DELETE /v1/workspaces/:id` | deleted workspaces: the cron, and a registration of the same owner (404 counts as done). It does **not** free the owner's free allowance: the owner is blocked until the end of the period the holder was deleted in (or until the grant the holder still awaited). A workspace registered meanwhile holds the allowance but gets `current` = 0 credits, a revocation mark, and `next` = the default plan's credits at its first reset from then on |
| `GET /v1/default-plan` | 5 minute cron |

## Flows

- **Creation** (`WorkspacesService.createWorkspace` is the only path): on `WORKSPACE_CREATING_EVENT`, in the creation transaction, a `pending` row and the default plan's allowance; 0 when the owner has another workspace (advisory lock per owner), a deleted one that still has its row, or no default plan was ever fetched. After commit (`WORKSPACE_INITIALIZING_EVENT`) the registration runs without being awaited.
- **Registration** (`register`): the control plane gives the free allowance to whoever it hears of first, so it first gets the owner's unreported deletions, then the owner's older never-registered workspaces (`pending`, version 0), oldest first; those without a row yet (the mode was just turned on) are enrolled for that. A failure leaves this one `pending`.
- **Every 5 minutes** (`@Lock`): default plan; enrol the 200 oldest workspaces without a row (allowance for an owner's oldest only, anchor = now, stored before the call); scheduled changes; purge tombstones; plan changes; deletions; `pending` rows; owner changes. Each upstream step takes no new workspace after 40 s; one workspace can need several calls.
- **Hourly** (`@Lock`): scheduled changes; plans whose period resets within 2 hours (read 500 at a time from a random one), plans not fetched for 6 days, then `logger.error` for snapshots older than 7 days.
- Both crons check the mode before taking the lock, so without it Redis is not touched.
- **Scheduled changes** (`applySchedule`): `nextEffectiveAt` is a reset of `periodAnchor`, not necessarily the next one. From the stored snapshot, without the control plane: once the period before it has begun, the credits get the `next` allowance; once it is due, a period not yet opened takes it too (`includeDuePeriod`). Only if no run happens during that whole period before, and a debit or the sweep opens the switch period first, does it open with the old allowance.
- **Refresh route**: one upstream call per workspace per 30 s across replicas (Redis `ee:workspace-plan:refresh:<id>`); other callers, and every caller while the control plane is down, get the stored plan.

## Invariants

- Only a `version` greater than the stored one is applied (`bigint`: compare with `BigInt`, never as text). A deferred snapshot (anchor too far ahead) keeps its version in `snapshot.deferredVersion`, and older answers are stale against it.
- `current.limits.monthlyCredits` (or `next` once `nextEffectiveAt` has passed) goes to `setAllowance` with the anchor; on an unchanged anchor that call passes `includeDuePeriod`, so a period due but not opened takes it. The `next` allowance is a second call with the same anchor, without it, so it counts from the next reset, and only when `nextEffectiveAt` is not later than the end of the running period.
- **Known limit**: an opened period keeps its allowance. When a debit or the sweep opens it before core has read the version that changes it (a change cancelled or an allowance lowered just before the reset), it runs with the one set before. There is no top-up or take-back.
- Lock order: plan row, workspace row (`FOR KEY SHARE`), credit account. Debits and revocations lock the account only. Never an HTTP call inside a transaction.
- Credits only through `WORKSPACE_CREDITS_PORT`, never the ledger or its tables. `credit-period.ts` (a pure function) is the one import from `ee/workspace-credits`.
- Anchors have millisecond precision. An anchor earlier than the stored one, or over 5 minutes ahead, is not taken: an error is logged, the stored one is kept and the rest of the snapshot applies. For one too far ahead the version is not advanced, the row stays `pending` and a revocation mark is not stored, so a later run takes it.
- A row provisioned with 0 credits has its credit account anchored 1 ms before the row: the confirmed plan echoes the row's anchor, and the credits then grant at once what it allows.
- **Revocation** (`revokePlanCreditsIssuedBefore` later than `creditsRevokedBefore`): revoke every live plan grant that starts before the mark or off the period grid of the plan's anchor (a reset of the old one), and every one when the plan allows 0 now (`isRevocable`); save the snapshot (row `pending`), revoke again (saving may settle a period under the old allowance), then store the mark and confirm. `revokeGrant` commits on its own, so a crash at any point leaves the mark unstored and the next sync, even of the same version, repeats it without revoking anything twice.
- A row outlives its workspace: until the deletion is reported, then a month as a tombstone (`status = 'deleted'`, `syncedAt` = the report) which keeps the owner from new free credits. A never-registered one is sent with `PUT` before its `DELETE`. A `PUT` that ends after the report reopens the tombstone, answered or not (it may have arrived after the `DELETE`), so the deletion is reported again. Archived and soft-deleted workspaces still exist and are not deleted.

## Failure rules

- Control plane down or slow: the stored plan stays, the credits keep opening periods from it, the next run retries. Workspace creation never waits for it.
- A workspace that cannot be applied from a changes page (or is left when the step runs out of time) is marked `pending`; the cursor passes the page. `pending` rows are retried with the owners in random order, so failing ones cannot starve the rest, and each owner's oldest first.
- The cursor does not move while the changes cannot be read.
- Refused or invalid answers (`ControlPlaneResponseError`) log at error level, unreachable at warn; neither carries the secret, a body or an owner id.

## Testing

`*.spec.ts` here; `test/workspace-plan.e2e-spec.ts` against the fake control plane of `test/helpers/control-plane.ts`.
