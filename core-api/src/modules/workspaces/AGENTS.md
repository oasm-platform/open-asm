# workspaces module

Tenants: workspaces, their members, permission groups and invitations. It also owns the membership lookup that `WorkspacePermissionGuard` (in `src/common/guards/`) runs on every workspace-scoped route.

## Layout

- `workspaces.module.ts`: `@Global()` on purpose: `WorkspacePermissionGuard` (behind `@WorkspaceAccess`, on controllers in some 20 modules) injects `WorkspacesService`, so this module is the tenancy kernel, like `AuthModule`. Exports `WorkspacesService`. Imports `ArtifactsModule`, `NotificationsModule`.
- `workspaces.controller.ts`: all `/workspaces` routes.
- `workspaces.service.ts`: CRUD, configs, archive; `getMembershipWithPermissions` delegates to the membership service and stays here for the guard and other modules.
- `workspace-invitations.service.ts` (`WorkspaceInvitationsService`): create, list, preview, accept, decline and cancel invitations, and the invitation notifications.
- `workspace-members.service.ts` (`WorkspaceMembersService`): list members with their groups, replace a member's groups, remove a member (`assertMemberMutable`, audit rows in the same transaction, pseudonymization after commit).
- `workspace-permission-groups.service.ts` (`WorkspacePermissionGroupsService`): the permission catalog, group CRUD, `seedOwnerPermissionGroup` (called inside the creation transaction), and the no-escalation checks members and invitations share (`assertCanGrantGroups`, `findValidPermissionGroups`). `getAllPermissionKeys()` is public: the apikeys module validates API key scopes against it. Exports `OWNER_PERMISSION_GROUP_NAME` and `WILDCARD_PERMISSION`.
- `workspace-membership.service.ts` (`WorkspaceMembershipService`): the membership row plus the union of the member's permission keys (`getMembershipWithPermissions`), and `getCurrentPermission`.
- `permission-catalog.json`: the list of valid `resource.action` keys. Read from disk at call time by `getPermissionCatalog()` (shipped to `dist/` through the `**/*.json` asset rule in `nest-cli.json`).
- `entities/`: `Workspace`, `WorkspaceMembers`, `WorkspacePermission`, `WorkspaceMemberPermission`, `WorkspaceInvitation`.
- `workspaces.doc.ts`: `GetManyWorkspaceDoc()` is unused and does not return its decorator.

## How workspace access resolves (used by every module)

- `@WorkspaceAccess(...keys, { workspaceParam? })` (`common/decorators/workspace-access.decorator.ts`) = `UseGuards(WorkspacePermissionGuard)` + `@WorkspacePermissions(keys)`. No keys means any member passes.
- The guard picks the workspace id in this order: `:workspaceId` param, the param named by `workspaceParam`, the `X-Workspace-Id` header / `wid` cookie (`getWorkspaceIdFromRequest`), and last the generic `:id` param. On feature routes `:id` is an entity id, so a request without the header ends in a 403, not a lookup of that entity.
- A non-UUID id is a 400. A non-member gets 403, never 404.
- It sets `request.workspaceId`, `request.membership` and `request.permissions` (union of keys over all the member's groups).
- Passes when the keys contain `*`, or hold every required key. `x.write` implies `x.read`, nothing else is implied.
- `@WorkspaceId()` reads only the header/cookie and never the route param. On `/workspaces/:id` routes the service gets `id` from `@Param`.
- The guard only runs where `@WorkspaceAccess` is applied. The global `AuthGuard` checks the session only. A route without the decorator has no tenant check at all.

## Public surface

| Route | Permission |
|---|---|
| `POST /workspaces` | session only; max `LIMIT_WORKSPACE_CREATE` (5) owned workspaces |
| `GET /workspaces` | session only; lists the user's memberships and sets the `wid` cookie. Each row carries `isBanned`, `banReason` and `banExpires`, derived with `isWorkspaceBanned` (`banReason`/`banExpires` are null unless the ban is live), so every member sees the reason; the console reads them for the ban banner, the switcher icon and the locked run buttons |
| `GET /workspaces/current-permission` | `@WorkspaceAccess()` |
| `GET/PATCH configs` | `workspace.config` |
| `GET/PATCH settings/agents` (`WorkspaceAgentSettingsDto`: `{ httpLogTlsIntercept }`) | `workspace.config`; PATCH publishes `workspace.config.updated` (same audit action as `PATCH configs`, the audit catalog has one entry per action) with `changes: { httpLogTlsIntercept?: { after } }` (booleans only, never raw input) so the toggle is attributable. `null` is a validation error and a patch with no setting is `InvalidInputError`, so every success is a real write |
| `GET members` | `member.read`; opted in to API keys with `@ApiKeyAccess()`. `getMembersWithPermissions` selects only `user.id`, `user.name` and `user.image` at the query, so no other user column is read |
| `GET :id` | `workspace.read`; `getWorkspaceById` strips `dek`, `dekAt` and the ban columns, and reduces `owner` and each member's `user` to `{ id, name, image }` (no email, role or ban state). `settings` is returned whole: it holds only the `agents` flag and the `vulnerabilityManagement` SLA numbers, no secrets. Internal code reads the entity directly (`dek` is not `select: false`); a new section in `settings` must stay secret-free or be stripped here |
| `GET permissions`, `GET permissions/catalog`, `GET invitations` | `member.read` (the invitation list also uses `member.read`) |
| `PATCH/DELETE members/:memberId` | `member.write` |
| `POST/PATCH/DELETE permissions[/:permissionId]` | `workspace.write` |
| `POST invitations`, `POST invitations/:invitationId/cancel` | `invitation.write` |
| `POST invitations/accept`, `POST invitations/decline` | session only; the email must match |
| `GET invitations/:token` | `@Public()` preview |
| `GET/PATCH/DELETE :id`, `PATCH :id/archived` | `workspace.read` / `workspace.write` / `workspace.delete` with `workspaceParam: 'id'`; only `GET :id` carries `@ApiKeyAccess()` |

API keys (the `apikeys` module) may call only `GET :id` and `GET members` here. Every other route in this controller is refused for a key by `ApiKeyAccessGuard`. The old workspace API key is gone: no `GET api-key`, no `POST :id/api-key/rotate`, no `workspace.api_key.rotated` event.

Password confirmation (`@RequirePasswordConfirmation()`): `PATCH/DELETE members/:memberId`, `POST/PATCH/DELETE permissions[/:permissionId]`, `POST invitations` and `DELETE :id` require a recent password confirmation cookie for browser sessions (403 `PASSWORD_CONFIRMATION_REQUIRED`; prompt in the console). It runs after `@WorkspaceAccess` and skips API keys and SSO-only users. Cancelling an invitation and accepting/declining are not protected.

`GET configs` returns each config's English `@ApiProperty` `title`/`description`. The console settings card (`console/src/pages/settings/components/workspace-configs.tsx`) maps known keys to `admin.workspaceEdit.discovery.*` translations; a new config shows its English title until it gets a key there.

Events (via `@PublishEvent`): `workspace.created`, `workspace.updated` (update and archive), `workspace.config.updated`, `member.invited`, `member.invitation.cancelled`. Workspace delete, member update/remove and permission group CRUD do not publish. They write audit rows with `AuditService.recordInTx` in the same transaction.

Service methods other modules call: `getMembershipWithPermissions` (guard, events, storage, agent tools), `getWorkspaceByIdAndOwner` (targets, internal-networks, agents skills), `getWorkspaceConfigValue`, `getAgentSettings` (agents' `execute_remote_command`), `getWorkspacesByIds` (loads `owner`), `getMemberOfWorkspaceByJobId`, `isBanned` and `assertNotBanned` (the workflow-run gate, see Invariants).

## Data model

- `workspaces`: `owner` FK with `ON DELETE CASCADE` from `users`, so deleting a user wipes their workspaces. That is why user deletion is disabled in `auth.ts`. Has a `deletedAt` column, but `deleteWorkspace` **hard-deletes** (`manager.delete`, with the audit row in the same transaction) after awaiting `WORKSPACE_DELETING_EVENT`, on which the targets module deletes the workspace's targets in its own statement. Artifact objects are removed in the background (`artifactsService.deleteWorkspaceObjects`).
- `dek` / `dekAt`: a wrapped per-workspace data key, generated at create with `WorkspaceEncryptionService.generateWrappedDEK()` (`src/services/workspace-encryption/`). That service caches unwrapped DEKs and backfills missing ones at boot. Never write `dek` yourself.
- `settings` (jsonb, keyed by section). Only `settings.agents.httpLogTlsIntercept` (defaults to `false`: a missing key reads as the default) is used, through `getAgentSettings` / `updateAgentSettings`. The update is a single `UPDATE … SET settings = coalesce(settings,'{}') || jsonb_build_object('agents', … || :patch)`, never a read-modify-write and never `repo.update({id}, dto)`, so other sections and keys survive concurrent writes. Both answer `NotFoundError('Workspace not found')` for an unknown id.
- `Workspace` declares inverse relations only for its own tables (`workspaceMembers`, `permissions`). Workers, tools, statistics, workflows and internal networks point at it one-way.
- `banned` (boolean), `banReason` (text), `banExpires` (`date`), all nullable: the three columns a banned user has, set by a platform admin through `PATCH admin/workspaces/:id/banned`. Unban clears all three. `banned = true` with no `banExpires` is permanent. Not the same as `archivedAt`, which only filters workspace lists and makes invitations refuse.
- No API key column: the old `apiKeyId` relation is gone (the migration is the integrator's). API keys now belong to a member (owned by the apikeys module).
- `workspace_members`: unique `(workspaceId, userId)` index `IDX_wm_workspace_user_unique` (migration `1786002229271`, declared on the entity).
- Constraint names in this module are the migrations' hand-picked ones (`FK_wp_workspace`, `IDX_wp_workspace_name`, `FK_wmp_member`, `FK_wi_workspace`, ...), declared on the entities with `foreignKeyConstraintName` / named `@Index` so `migration:generate` stays quiet; `IDX_wi_workspace_email_pending` (partial, on `lower(email)`) is `synchronize: false`. `scripts/check-migration-drift.sh` fails CI on drift.
- `workspace_permissions`: unique `(workspace, name)`. The service also checks names case-insensitively. `permissions` is a `text[]`. `isSystem` marks the `Admin` group (`OWNER_PERMISSION_GROUP_NAME`, holds `['*']`).
- `workspace_member_permissions`: member ↔ group join table, both sides cascade.
- `workspace_invitations`: stores only `tokenHash` (sha256), `permissionIds uuid[]`, status `InvitationStatus`, 7-day `expiresAt`. Cancelling sets status `CANCELLED` and keeps the row.

## Invariants

- Create runs the workspace, the owner membership, `seedOwnerPermissionGroup` and `WORKSPACE_CREATING_EVENT` (listeners write through the event's `manager`) in one transaction. Default workflows are created afterwards, outside it.
- `*` is reserved for the system group: create/update of a group rejects it, and system groups cannot be edited or deleted.
- Group keys must exist in `permission-catalog.json`. `template.read/write` and `workspace.apikey` (`RETIRED_PERMISSION_KEYS`) are dropped silently on group create/update, and `assertCanGrantGroups` ignores them in stored groups, so a group that still holds one stays editable. A retired key stored in a group is never checked by any route, so it grants nothing. `workspace.apikey` is replaced by the `apikey` resource: `apikey.write` (create, view, edit, disable, enable and delete your own keys) and `apikey.manage` (view, disable, enable and delete every member's keys; editing stays with the owner). `worker.write` now guards the worker join-key routes.
- No privilege escalation: you may only grant keys or groups whose keys you already hold (`assertCanGrantPermissionKeys`, `assertCanGrantGroups`). Holding `*` bypasses this.
- `assertMemberMutable`: you cannot change your own membership, the owner, or any holder of a system group.
- Invitations go only to emails that already have accounts and are not yet members. The response returns counts only, so it never reveals which emails exist. System groups cannot be assigned by invite. Accept is a conditional `PENDING → ACCEPTED` update, so it consumes the token once, and it only adds groups. Archived workspaces refuse invite and accept.
- `getWorkspaceByIdAndOwner` checks ownership, not permissions. Routes behind it reject non-owner members even when they hold the key.
- **A banned workspace runs no workflows.** `isWorkspaceBanned` (`workspace-ban.ts`, pure) is the one rule: `banned` and either no `banExpires` or not yet past it (`banExpires` comes back from Postgres as a `YYYY-MM-DD` string). Gates: `WorkflowRunnerService.startRun` (`assertNotBanned`, `ForbiddenError` carrying the reason), `advance` (cancels the run), `JobDispatchService` claim, project cron/event triggers, `TriggerWorkflowService`. `isBanned` / `assertNotBanned` clear the three columns of an expired ban on the way, as better-auth does for a user. `banExpires` is a `date`, read as UTC midnight (the SQL gates cast it with `AT TIME ZONE 'UTC'`); `banExpiresOn` stores the first UTC midnight at or after now + the requested seconds, so a ban never ends early. The clear of an expired ban is conditional on the `banned`/`banExpires` that were read. Member API access is **not** blocked by a ban.

## Coupling

- No dependency on the tools module: inside the creation transaction `createWorkspace` emits `WORKSPACE_CREATING_EVENT` (`workspace.events.ts`, payload `{ workspaceId, manager }`) with `emitAsync` and awaits it; `ToolsService.onWorkspaceCreating` (`suppressErrors: false`) inserts the preinstalled connectors' `workspace_tools` rows with that manager, so a failure rolls the creation back.
- No dependency on the workflows module: `createWorkspace` emits `WORKSPACE_INITIALIZING_EVENT` (`workspace.events.ts`) with `emitAsync` after the transaction commits and awaits it. `WorkflowTemplateService` creates the default workflows on it; its failure fails the creation (`suppressErrors: false`).
- Imports `NotificationsModule` for `NotificationsService` (used by `WorkspaceInvitationsService` only); uses the global `AuditService` and `WorkspaceEncryptionService`.
- The controller calls each service directly. Only `WorkspacesService` is exported; other modules reach membership through its `getMembershipWithPermissions`.
- These write the `workspaces` table directly: `admin/workspaces` (name, description, configs, `archivedAt`, the ban columns), `WorkspaceEncryptionService` (`dek`), plus reads in reports, statistic, artifact quota and workflow-template. `admin/users` and `artifacts` read `workspace_members`.
- Writes no other module's table (the tools rows above are written by the tools module's listener). `deleteWorkspace` emits `WORKSPACE_DELETING_EVENT` (`workspace.events.ts`) with `emitAsync` before the workspace row goes; `TargetsService.onWorkspaceDeleting` (`suppressErrors: false`) removes the targets, and a failure there keeps the workspace. It still reads `targets` (`getWorkspaceIdByTargetId`) and `jobs` (`getMemberOfWorkspaceByJobId`).

## Testing

`workspaces.service.spec.ts` (large), `workspace-invitations.service.spec.ts`, `workspace-membership.service.spec.ts`, `workspace-members.service.spec.ts`, `workspace-permission-groups.service.spec.ts`, `workspaces.controller.spec.ts` (permission metadata and audit wiring). The guard and decorators have specs in `src/common/guards/` and `src/common/decorators/`.
