# workspace-credits module

The core side of workspace credits: the port, its types, the read routes and the CE default that meters nothing. The metered implementation is commercial (`src/ee/workspace-credits`).

## Layout

- `workspace-credits.port.ts`: `WORKSPACE_CREDITS_PORT`, `WorkspaceCreditsPort` and every input and output type.
- `workspace-credits.errors.ts`: `InsufficientCreditsError` (a `ConflictError` with `required` and `available`).
- `unmetered-workspace-credits.ts`: CE default.
- `workspace-credits.module.ts`: `WorkspaceCreditsModule.register(binding?)`.
- `workspace-credits.controller.ts`, `dto/`: the workspace routes.
- `workspace-credits.mappers.ts`: what of a grant or transaction leaves the server.
- `workspace-credits-enabled.guard.ts`: `WorkspaceCreditsEnabledGuard`, 404 while nothing is metered.

## Public surface

- `WORKSPACE_CREDITS_PORT`, provided by the `@Global()` dynamic module that `combine.module.ts` registers once. Inject the token; do not register the module again.
- Routes, all `@WorkspaceAccess('workspace.read')`, workspace from `X-Workspace-Id`, no API key access:
  - `GET /workspace-credits`: the balance; `{ metered: false }` while nothing is metered.
  - `GET /workspace-credits/grants` (`category`, `includeClosed`), `GET /workspace-credits/transactions` (`type`, `status`, `from`, `to`, `cursor`, `limit` 1-100, default 50), `GET /workspace-credits/transactions/:id` (with allocations): 404 while nothing is metered.
- Platform admins have their own routes in `modules/admin/workspaces`, which also use this folder's DTOs, mappers and guard.
- No events or queues here.

## Invariants

- The default runs no SQL: `debit` answers `{ metered: false }`, `canAfford` is true, `requestGrant` / `requestRefund` return null, lists are empty, `getTransaction` is a 404.
- The binding comes from `src/ee-registration.ts`, the only core file that imports `ee/`. Even with a binding, the default is used while control plane mode is off.
- Never import `ee/` from here, specs included: the core must build and test without that folder.
- Members never see `idempotencyKey`, `createdBy` or `metadata`; map with `workspace-credits.mappers.ts`, never return port objects as they are. `reason` is visible to them.
- The guard of `register()`'s controller needs `WorkspacesService` (global): a spec that compiles the module must `.overrideGuard(WorkspacePermissionGuard)`.
- Errors thrown by the port need an `errors` key in `src/i18n`; `InsufficientCreditsError` builds its message in `super()`, which `i18n.errors.spec.ts` does not scan (`i18n.credits.spec.ts` covers it).

## Testing

`*.spec.ts` here; the binding's own spec is in `src/ee/workspace-credits`.
