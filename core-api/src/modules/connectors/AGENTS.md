# connectors module

In-memory catalogue of scanner connectors (container images the worker runs), loaded from `resources/connectors/manifest.json`, plus the public logo route. It has no database tables. This is not `integrations/connectors/`, which holds the third-party app connectors.

## Layout

- `connector-registry.service.ts`: `ConnectorRegistryService`, the `ConnectorManifestEntry` / `ResourceDefaults` types, and the manifest parsing.
- `connector-logo.controller.ts`: `ConnectorLogoController`.
- `connectors.module.ts`: declares both and exports only the registry.

## Public surface

- `GET connectors/:file` (served as `/api/connectors/:file`): `@Public()`, no auth. Streams `connectors/<file>` from the `system` storage bucket with a long `Cache-Control`. Content-Type is set only for png/jpg/jpeg/svg/webp.
- Exports `ConnectorRegistryService`:
  - `getConnector(slug)` / `getAllConnectors()`: raw manifest entries, keyed by `slug`.
  - `getAgentConnectors()`: entries with `agentTool === true` **and** a non-empty `image`.
  - `getPreinstalledImages()`: distinct non-empty images of the `preinstalled` entries, in manifest order. `workers` returns them on gRPC Join (`JoinResponse.preinstalled_images`) for the worker's background pre-pull.
  - `getResourceDefaults(slug)`: `{ cpu, memory, timeoutSeconds }`, never null.
  - `getConnectorSchema(slug)` / `getEffectiveSchema(slug)`: `configSchema` only (`source` is `'configSchema'` or `null`).
  - `requiresConfig(slug)`: true only when the `configSchema` has a non-empty `required` list. The one rule for "needs a profile or inline config to run", used by `jobs-registry` (`createNewJob` fail-fast) and `projects/project-workflows.service.ts`. A schema of only optional fields does not require one.
- No routes list connectors. Those live in `tools` / `jobs-registry`.

## Invariants

- The manifest loads once in `onModuleInit` from `path.resolve(process.cwd(), 'resources/connectors/manifest.json')`, so the process must start with `core-api/` as its cwd. A missing file, invalid JSON or an empty `connectors` array only logs a warning, and the registry stays empty: every lookup returns `null`/`[]` and boot does not fail.
- `resourceDefaults` are validated per field. CPU matches `^[0-9]+(\.[0-9]+)?m?$`. Memory is an integer with an optional `Mi|Gi|Ki|M|G|K` suffix (the worker rejects fractions). `timeoutSeconds` is a positive integer. Each invalid or missing field falls back on its own to `500m` / `512Mi` / `600`, and an unknown slug gets all three defaults.
- `egress` is `direct` or absent (= proxy). `jobs-registry.controller.ts` and `agents/tools/connector.tools.ts` turn `egress === 'direct'` into `directEgress` on the gRPC Job / ToolRun; the worker then skips its egress proxy for that container. Send it camelCase: proto-loader runs with `keepCase: false` and drops snake_case keys.
- `configInband: true` marks a connector whose SDK reads its config from `ExecuteJob`; `jobs-registry.controller.ts` sends it as `Job.configInband` and the worker then leaves `OASM_CONFIG` out of the container env. Absent = false (env kept, for images built on older SDKs).
- `CONNECTOR_IMAGE_REGISTRY` (`common/config/connector-image-registry.ts`, also checked by `env.schema.ts`) is applied in `onModuleInit`: every `image` starting with `ghcr.io/oasm-platform/` (registry host compared case-insensitively) gets that prefix replaced by the registry (tag and digest kept), other images are untouched. The stored entries carry the rewritten image, so every consumer (job dispatch, agent `ToolRun`, `browserImage`, `GET tools/connectors/...`) sees it; never cache raw manifest images elsewhere. An invalid value throws there (boot fails) even when the manifest is missing.
- `manifest.json` is generated (`task sync-connectors`) and must not be hand-edited. Change the manifest upstream and re-sync.
- Duplicate slugs in the manifest: the last entry wins (plain `Map.set`).

## Coupling

- Imported by `tools`, `jobs-registry`, `workers`, `projects`, `agents` and `workspace-proxies`. The main callers are `tools.service.ts` / `tool-config-profiles.service.ts` (schemas, config validation), `jobs-registry` (image and resource defaults at dispatch), `workers.service.ts` (`getAllConnectors`, logo URL `/connectors/<slug>.png`), `projects/project-workflows.service.ts`, and `agents/tools/connector.tools.ts` (`getAgentConnectors`, `getResourceDefaults`), `agents/tools/workspace.tools.ts` (`getConnectorSchema`, for `display_available_tools`), `agents/tools/remote-execute.tool.ts` (`getConnector('screenshot')`, read at send time for the image sent with agent `browser` commands), and `workspace-proxies.service.ts` (`getAllConnectors`, to list `egress: direct` connectors as unable to use upstream proxies).
- Imports `StorageModule` for `StorageService` (connector logos).
- Logo files are written by `tools/tool-sync.service.ts` (`connectors/<slug>.png` in the `system` bucket), not by this module.
- Imports `ManifestCapability` (type only) from `tools/tool-categories`.

## Testing

`connector-registry.service.spec.ts` (`requiresConfig`; image rewrite and `getPreinstalledImages` against a temp manifest via a mocked `process.cwd`) and `common/config/connector-image-registry.spec.ts`. Consumers mock `ConnectorRegistryService` (see `jobs-registry/*.spec.ts`, `workers/workers.service.spec.ts`, `tools/*.spec.ts`).
