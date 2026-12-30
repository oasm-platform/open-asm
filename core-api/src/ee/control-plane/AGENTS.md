# ee/control-plane

Commercial. Control plane mode and the core's copy of each workspace's plan. The control plane server owns plans, subscriptions and payments; core only calls it, never the other way round, and never while a user creates jobs.

## Layout

- `control-plane.config.ts`: reads the two `.env` variables. `control-plane-mode.ts`: `CONTROL_PLANE_MODE`, decided once at boot.
- `control-plane.client.ts`: every HTTP call (contract v1), zod-validated.
- `workspace-plan.entity.ts`: `ee_workspace_plans`. `plan-rules.ts`: effective entitlements and the anchor rule (pure).
- `workspace-plan.service.ts`: provisioning, apply, revocation, refresh, view. `workspace-plan.sync.ts`: event listeners and the two crons.
- `workspace-plan.binding.ts`: gives `WORKSPACE_PLAN_PORT` the service in mode on, the CE default otherwise.

## Turning the mode on and off

- On: set both `CONTROL_PLANE_API_URL` (with the `/api` prefix; https except localhost) and `CONTROL_PLANE_SECRET` (32+ characters) and restart **every** replica. It is recorded in `system_configs.settings.controlPlane` (`enabled`, `apiUrl`, `activatedAt`); the secret is never stored.
- Removing the variables does not turn it off: the mode stays on, logs an error at boot, calls nothing and still meters.
- Off: delete that section (`UPDATE system_configs SET settings = settings - 'controlPlane'`) **and** restart with both variables empty. Plan and credit rows stay in the database. A dev or test database that once had the mode on keeps it until then.
- Off means: listeners and crons return at once, no HTTP, no `ee_*` row, `POST /workspace-plan/refresh` is 404.

The same section also holds what the cron stores: `cursor` (plan changes) and `defaultPlan`.

## Contract v1 (core's side)

`Authorization: Bearer <secret>`, JSON, 5 s timeout, 64 KB cap, no redirects.

| Call | Used by |
|---|---|
| `PUT /v1/workspaces/:id` `{ ownerUserId, periodAnchor }` | registration, `pending` retries, owner changes |
| `GET /v1/workspaces/:id/plan?refresh=` | plan changes, hourly cron, refresh route (404: register) |
| `GET /v1/plan-changes?cursor=&limit=` | 5 minute cron |
| `DELETE /v1/workspaces/:id` | deleted workspaces (404 counts as done) |
| `GET /v1/default-plan` | 5 minute cron |

## Flows

- **Creation** (`WorkspacesService.createWorkspace` is the only path): on `WORKSPACE_CREATING_EVENT`, in the creation transaction, a `pending` row and the default plan's allowance; 0 when the owner has another workspace (advisory lock per owner) or no default plan was ever fetched. After commit (`WORKSPACE_INITIALIZING_EVENT`) the registration runs without being awaited.
- **Every 5 minutes** (`@Lock`): default plan; enrol the 200 oldest workspaces without a row (allowance for an owner's oldest only, anchor = now, stored before the call); plan changes; `pending` rows; deletions; owner changes. Each upstream step starts no call after 40 s.
- **Hourly** (`@Lock`): plans whose period resets within 2 hours, plans not fetched for 6 days, then `logger.error` for snapshots older than 7 days.
- **Refresh route**: one upstream call per workspace per 30 s across replicas (Redis `ee:workspace-plan:refresh:<id>`); other callers, and every caller while the control plane is down, get the stored plan.

## Invariants

- Only a `version` greater than the stored one is applied (`bigint`: compare with `BigInt`, never as text).
- `current.limits.monthlyCredits` (or `next` once `nextEffectiveAt` has passed) goes to `setAllowance` with the anchor; a different `next` allowance is a second call with the same anchor, so it counts from the next reset.
- Lock order: plan row, workspace row (`FOR KEY SHARE`), credit account. Debits and revocations lock the account only. Never an HTTP call inside a transaction.
- Credits only through `WORKSPACE_CREDITS_PORT`, never the ledger or its tables. `credit-period.ts` (a pure function) is the one import from `ee/workspace-credits`.
- Anchors have millisecond precision. An anchor earlier than the stored one, or over 5 minutes ahead, is not taken: an error is logged, the stored one is kept and the rest of the snapshot applies.
- A row provisioned without a default plan has its credit account anchored 1 ms before the row: the confirmed plan echoes the row's anchor, and the credits then grant the period.
- **Revocation** (`revokePlanCreditsIssuedBefore` later than `creditsRevokedBefore`): revoke the plan grants starting before the mark, save the snapshot (row `pending`), revoke again (saving may settle a period under the old allowance), then store the mark and confirm. `revokeGrant` commits on its own, so a crash at any point leaves the mark unstored and the next sync, even of the same version, repeats it without revoking anything twice.
- A row outlives its workspace until the deletion is reported. Archived and soft-deleted workspaces still exist and are not deleted.

## Failure rules

- Control plane down or slow: the stored plan stays, the credits keep opening periods from it, the next run retries. Workspace creation never waits for it.
- A workspace that cannot be applied from a changes page (or is left when the step runs out of time) is marked `pending`; the cursor passes the page. `pending` rows are retried in random order, so failing ones cannot starve the rest.
- The cursor does not move while the changes cannot be read.
- Refused or invalid answers (`ControlPlaneResponseError`) log at error level, unreachable at warn; neither carries the secret, a body or an owner id.

## Testing

`*.spec.ts` here; `test/workspace-plan.e2e-spec.ts` against the fake control plane of `test/helpers/control-plane.ts`.
