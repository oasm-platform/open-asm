# workspace-plan module

The core side of workspace plans: the port, the CE default without plans and the refresh route. The implementation that asks a control plane is commercial (`src/ee/control-plane`).

## Layout

- `workspace-plan.port.ts`: `WORKSPACE_PLAN_PORT`, `WorkspacePlanPort` (`isEnabled`, `refresh`), `WorkspacePlanView`.
- `disabled-workspace-plan.ts`: CE default.
- `workspace-plan.module.ts`: `WorkspacePlanModule.register(binding?)`.
- `workspace-plan.controller.ts`, `dto/`: the route.

## Public surface

- `POST /workspace-plan/refresh` (`@WorkspaceAccess('workspace.read')`, workspace from `X-Workspace-Id`): answers 200 with the refreshed plan, 404 while the port is disabled. No API key access. The commercial port asks upstream at most once per 30 s per workspace and answers with the stored plan in between or when the control plane is down.
- `WORKSPACE_PLAN_PORT`, exported by the module that `combine.module.ts` registers once. Not global: nothing outside this module injects it.

## Invariants

- The default never calls a control plane: `isEnabled()` is false and `refresh` is a 404.
- The binding comes from `src/ee-registration.ts`, the only core file that imports `ee/`. Even with a binding, the default is used while control plane mode is off.
- Never import `ee/` from here, specs included: the core must build and test without that folder.

## Testing

`*.spec.ts` here.
