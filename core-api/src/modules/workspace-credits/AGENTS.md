# workspace-credits module

The core side of workspace credits: the port, its types and the CE default that meters nothing. The metered implementation is commercial (`src/ee/workspace-credits`).

## Layout

- `workspace-credits.port.ts`: `WORKSPACE_CREDITS_PORT`, `WorkspaceCreditsPort` and every input and output type.
- `workspace-credits.errors.ts`: `InsufficientCreditsError` (a `ConflictError` with `required` and `available`).
- `unmetered-workspace-credits.ts`: CE default.
- `workspace-credits.module.ts`: `WorkspaceCreditsModule.register(binding?)`.

## Public surface

- `WORKSPACE_CREDITS_PORT`, provided by the `@Global()` dynamic module that `combine.module.ts` registers once. Inject the token; do not register the module again.
- No routes, events or queues yet.

## Invariants

- The default runs no SQL: `debit` answers `{ metered: false }`, `canAfford` is true, `requestGrant` / `requestRefund` return null, lists are empty, `getTransaction` is a 404.
- The binding comes from `src/ee-registration.ts`, the only core file that imports `ee/`. Even with a binding, the default is used while control plane mode is off.
- Never import `ee/` from here, specs included: the core must build and test without that folder.

## Testing

`*.spec.ts` here; the binding's own spec is in `src/ee/workspace-credits`.
